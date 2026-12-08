import type { AuthorizationParams } from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { OAuthClientInformationFull } from "@modelcontextprotocol/sdk/shared/auth.js";
import express, { type Request, type Response, type Router } from "express";
import { type Config, SCOPES } from "../config.js";
import { randomToken, safeEqual } from "../crypto.js";
import { log } from "../log.js";
import { e, errorPage, page } from "../web/html.js";
import { normalizeScopes, type TuttiOAuthProvider } from "./provider.js";

interface Pending {
  client: OAuthClientInformationFull;
  params: AuthorizationParams;
  scopes: string[];
  expiresAt: number;
}

/** Failed password attempts per IP: 10 per 15 minutes. */
export class LoginThrottle {
  private readonly fails = new Map<string, number[]>();
  constructor(
    private readonly limit = 10,
    private readonly windowMs = 15 * 60 * 1000,
  ) {}
  private recent(ip: string): number[] {
    const now = Date.now();
    const list = (this.fails.get(ip) ?? []).filter((t) => now - t < this.windowMs);
    this.fails.set(ip, list);
    return list;
  }
  blocked(ip: string): boolean {
    return this.recent(ip).length >= this.limit;
  }
  fail(ip: string): void {
    this.recent(ip).push(Date.now());
  }
  succeed(ip: string): void {
    this.fails.delete(ip);
  }
}

/**
 * The consent page shown by /authorize. The pending authorization request stays on the
 * server; the form only carries its random id, which doubles as the CSRF token.
 */
export class ConsentPages {
  private readonly pending = new Map<string, Pending>();
  private provider?: TuttiOAuthProvider;
  readonly throttle = new LoginThrottle();

  constructor(private readonly config: Config) {}

  attach(provider: TuttiOAuthProvider): void {
    this.provider = provider;
  }

  render(
    res: Response,
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    error?: string,
    status = 200,
    requestId?: string,
  ): void {
    const now = Date.now();
    for (const [k, v] of this.pending) if (v.expiresAt < now) this.pending.delete(k);
    const id = requestId ?? randomToken();
    const scopes = normalizeScopes(params.scopes);
    this.pending.set(id, { client, params, scopes, expiresAt: now + 10 * 60 * 1000 });

    const wantsPublish = scopes.includes(SCOPES.publish);
    const configured = Boolean(this.config.adminPassword);
    const redirectHost = new URL(params.redirectUri).host;
    page(res, {
      title: "Authorize",
      status,
      body: `<div class="card">
  <h1>Connect to tutti-mcp</h1>
  <p class="muted"><strong>${e(client.client_name ?? "An MCP client")}</strong> wants access to tutti-mcp on <code>${e(this.config.publicUrl.host)}</code>.</p>
  ${error ? `<p class="err">${e(error)}</p>` : ""}
  ${configured ? "" : `<p class="err">No admin password is configured. Set TUTTI_MCP_ADMIN_PASSWORD and restart.</p>`}
  <form method="post" action="/consent">
    <input type="hidden" name="request_id" value="${e(id)}">
    <p>It will be able to:</p>
    <ul>
      <li>Create, change and preview listing drafts (nothing goes live)</li>
      ${wantsPublish ? `<li><label style="display:inline;font-weight:normal"><input type="checkbox" name="allow_publish" checked> Publish confirmed drafts on tutti.ch under your account</label></li>` : ""}
    </ul>
    <label for="password">Admin password</label>
    <input id="password" type="password" name="password" autocomplete="current-password" autofocus required>
    <div class="row">
      <button type="submit" name="action" value="allow">Allow</button>
      <button type="submit" name="action" value="deny" class="secondary" formnovalidate>Deny</button>
    </div>
  </form>
</div>
<p class="muted">Redirects to ${e(redirectHost)} after you decide.</p>`,
    });
  }

  router(): Router {
    const r = express.Router();
    r.post("/consent", express.urlencoded({ extended: false, limit: "8kb" }), (req, res) =>
      this.submit(req, res),
    );
    return r;
  }

  private submit(req: Request, res: Response): void {
    const body = (req.body ?? {}) as Record<string, string | undefined>;
    const id = body.request_id ?? "";
    const pending = this.pending.get(id);
    if (!pending || pending.expiresAt < Date.now() || !this.provider) {
      errorPage(res, "Session expired", "Start the connection again from your MCP client.");
      return;
    }
    const { client, params } = pending;
    if (body.action === "deny") {
      this.pending.delete(id);
      const url = new URL(params.redirectUri);
      url.searchParams.set("error", "access_denied");
      url.searchParams.set("error_description", "The user denied access.");
      if (params.state !== undefined) url.searchParams.set("state", params.state);
      res.redirect(302, url.href);
      return;
    }
    const ip = req.ip ?? "unknown";
    if (this.throttle.blocked(ip)) {
      this.render(
        res,
        client,
        params,
        "Too many failed attempts. Try again in 15 minutes.",
        429,
        id,
      );
      return;
    }
    const pw = this.config.adminPassword;
    if (!pw || !safeEqual(body.password ?? "", pw)) {
      this.throttle.fail(ip);
      log.warn("oauth.consent_failed", { ip });
      this.render(res, client, params, "Wrong password.", 401, id);
      return;
    }
    this.throttle.succeed(ip);
    this.pending.delete(id);
    const scopes = pending.scopes.filter(
      (s) => s !== SCOPES.publish || body.allow_publish === "on",
    );
    const { redirect } = this.provider.issueCode(client.client_id, params, scopes);
    log.info("oauth.authorized", { client_id: client.client_id, scope: scopes.join(" ") });
    res.redirect(302, redirect);
  }
}
