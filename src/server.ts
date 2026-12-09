import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import {
  createOAuthMetadata,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type NextFunction, type Request, type Response } from "express";
import { ALL_SCOPES, type Config } from "./config.js";
import type { Db } from "./db.js";
import { DraftService } from "./drafts/service.js";
import { log } from "./log.js";
import { buildMcpServer } from "./mcp/tools.js";
import { ConsentPages } from "./oauth/consent.js";
import { type MetadataFetcher, TuttiOAuthProvider } from "./oauth/provider.js";
import type { TuttiGateway } from "./tutti/gateway.js";
import { previewRouter } from "./web/preview.js";

const DOCS = "https://github.com/LukasMerzOrg/tutti-mcp";

/** Fixed-window request limit per token on /mcp. */
class RateLimiter {
  private readonly hits = new Map<string, { start: number; count: number }>();
  constructor(private readonly perMinute: number) {}
  allow(key: string): boolean {
    const now = Date.now();
    const cur = this.hits.get(key);
    if (!cur || now - cur.start >= 60_000) {
      if (this.hits.size > 10_000) this.hits.clear();
      this.hits.set(key, { start: now, count: 1 });
      return true;
    }
    cur.count++;
    return cur.count <= this.perMinute;
  }
}

export interface App {
  app: express.Express;
  drafts: DraftService;
  provider: TuttiOAuthProvider;
}

export function createApp(
  config: Config,
  db: Db,
  tutti: TuttiGateway,
  opts: { fetch?: typeof fetch; fetchClientMetadata?: MetadataFetcher } = {},
): App {
  const app = express();
  app.disable("x-powered-by");
  // Trust X-Forwarded-* only from the reverse proxy on a private network.
  app.set("trust proxy", "loopback, linklocal, uniquelocal");

  const drafts = new DraftService(db, config, tutti, opts.fetch);
  const consent = new ConsentPages(config);
  const provider = new TuttiOAuthProvider(db, config, consent, opts.fetchClientMetadata);
  consent.attach(provider);

  // ---------------------------------------------------------------- health
  app.get("/healthz", (_req, res) => {
    res.json({ status: "ok" });
  });
  let ready: { at: number; status: number; body: Record<string, unknown> } | undefined;
  app.get("/readyz", async (_req, res) => {
    if (!ready || Date.now() - ready.at > 60_000) {
      const body: Record<string, unknown> = { db: "ok" };
      let status = 200;
      try {
        db.prepare("SELECT 1").get();
      } catch {
        body.db = "error";
        status = 503;
      }
      if (!tutti.configured) {
        body.tutti = "not_configured";
        status = 503;
      } else {
        try {
          await tutti.ping();
          body.tutti = "ok";
        } catch (err) {
          body.tutti = (err as { code?: string }).code ?? "error";
          status = 503;
        }
      }
      ready = { at: Date.now(), status, body };
    }
    res.status(ready.status).json(ready.body);
  });

  // ---------------------------------------------------------------- OAuth
  const prm = {
    resource: config.resourceUrl.href,
    authorization_servers: [config.publicUrl.href],
    scopes_supported: ALL_SCOPES,
    bearer_methods_supported: ["header"],
    resource_name: "tutti-mcp",
    resource_documentation: DOCS,
  };
  // Root variant too; some clients look here before the path-specific one.
  app.get("/.well-known/oauth-protected-resource", (_req, res) => {
    res.json(prm);
  });
  // Same metadata the SDK serves, plus CIMD support (claude.ai's default client).
  const asMetadata = {
    ...createOAuthMetadata({
      provider,
      issuerUrl: config.publicUrl,
      scopesSupported: ALL_SCOPES,
      serviceDocumentationUrl: new URL(DOCS),
    }),
    client_id_metadata_document_supported: true,
  };
  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.json(asMetadata);
  });
  app.use(
    mcpAuthRouter({
      provider,
      issuerUrl: config.publicUrl,
      resourceServerUrl: config.resourceUrl,
      scopesSupported: ALL_SCOPES,
      resourceName: "tutti-mcp",
      serviceDocumentationUrl: new URL(DOCS),
      clientRegistrationOptions: { rateLimit: { windowMs: 60_000, limit: 30 } },
      tokenOptions: { rateLimit: { windowMs: 60_000, limit: 30 } },
      authorizationOptions: { rateLimit: { windowMs: 60_000, limit: 30 } },
      revocationOptions: { rateLimit: { windowMs: 60_000, limit: 30 } },
    }),
  );
  app.use(consent.router());

  // ---------------------------------------------------------------- preview pages
  app.use(
    previewRouter(drafts, {
      adminPassword: config.adminPassword,
      throttle: consent.throttle,
      secureCookie: config.publicUrl.protocol === "https:",
    }),
  );

  // ---------------------------------------------------------------- MCP
  const origins = new Set(
    [
      config.publicUrl.origin,
      "https://claude.ai",
      "https://claude.com",
      "https://www.claude.ai",
      ...config.allowedOrigins,
      ...(config.dev ? ["http://localhost:6274", "http://127.0.0.1:6274"] : []),
    ].map((o) => o.toLowerCase()),
  );
  const limiter = new RateLimiter(Number(process.env.TUTTI_MCP_RATE_LIMIT ?? 60));
  const bodyLimit = Math.ceil(config.maxImages * config.maxImageBytes * 1.4) + 1024 * 1024;

  app.use("/mcp", (req: Request, res: Response, next: NextFunction) => {
    const origin = req.headers.origin;
    if (origin && !origins.has(origin.replace(/\/+$/, "").toLowerCase())) {
      log.warn("mcp.origin_rejected", { origin });
      res.status(403).json({ error: "forbidden", message: "Origin not allowed." });
      return;
    }
    next();
  });
  app.use(
    "/mcp",
    requireBearerAuth({
      verifier: provider,
      resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(config.resourceUrl),
      expectedResource: config.resourceUrl,
    }),
  );
  app.use("/mcp", (req: Request, res: Response, next: NextFunction) => {
    if (!limiter.allow(req.auth?.token ?? "?")) {
      res.status(429).json({ error: "rate_limited", message: "Too many requests." });
      return;
    }
    next();
  });

  app.post("/mcp", express.json({ limit: bodyLimit }), async (req: Request, res: Response) => {
    const auth = req.auth;
    if (!auth) {
      res.status(401).end();
      return;
    }
    const server = buildMcpServer(drafts, db, config, auth.scopes, auth.clientId);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      log.error("mcp.error", { error: err instanceof Error ? err.message : String(err) });
      if (!res.headersSent)
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
    }
  });
  app.all("/mcp", (_req, res) => {
    res
      .status(405)
      .set("Allow", "POST")
      .json({ jsonrpc: "2.0", error: { code: -32000, message: "Method not allowed." }, id: null });
  });

  app.get("/", (_req, res) => {
    res.type("text/plain").send(`tutti-mcp: MCP endpoint at ${config.resourceUrl.href}\n`);
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status = (err as { status?: number }).status ?? 500;
    if (status >= 500)
      log.error("http.error", { error: err instanceof Error ? err.message : String(err) });
    if (!res.headersSent)
      res.status(status).json({ error: status === 413 ? "too_large" : "error" });
  });

  return { app, drafts, provider };
}
