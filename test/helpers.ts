import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { type Config, loadConfig } from "../src/config.js";
import { openDb } from "../src/db.js";
import { type App, createApp } from "../src/server.js";
import type {
  Category,
  ListingFormField,
  ListingFormValues,
  SearchHit,
  SearchHits,
  SearchOptions,
  TuttiGateway,
} from "../src/tutti/gateway.js";

process.env.TUTTI_MCP_QUIET = "1";

/** A 1x1 PNG. */
export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
/** A tiny JPEG header is enough for sniffing. */
export const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(64)]);

/** Fake tutti: "toys" needs field:itemCondition; titles containing "VERBOTEN" are rejected. */
export class FakeTutti implements TuttiGateway {
  configured = true;
  uploads: { filename: string; contentType: string; size: number }[] = [];
  saved: ListingFormValues[] = [];
  formCalls = 0;

  async form(values: ListingFormValues): Promise<ListingFormField[]> {
    this.formCalls++;
    const fields: ListingFormField[] = [
      {
        name: "listingType",
        label: "Kategorie",
        objectType: "category",
        mandatory: true,
        options: [
          { value: "toys", label: "Spielzeug" },
          { value: "books", label: "Bücher" },
        ],
        ...(values.listingType ? {} : { error: { message: "Pflichtfeld" } }),
      },
    ];
    if (!values.listingType) return fields;
    fields.push(
      {
        name: "subject",
        label: "Titel",
        objectType: "text",
        mandatory: true,
        minLength: 2,
        maxLength: 60,
        ...(String(values.subject).includes("VERBOTEN")
          ? { error: { message: "Unzulässiger Inhalt" } }
          : {}),
      },
      { name: "images", label: "Fotos", objectType: "images", maxImages: 5 },
    );
    if (values.listingType === "toys")
      fields.push({
        name: "field:itemCondition",
        label: "Zustand",
        objectType: "select",
        mandatory: true,
        options: [
          { value: "new", label: "Neu" },
          { value: "used", label: "Gebraucht" },
        ],
        ...(values["field:itemCondition"] ? {} : { error: { message: "Bitte auswählen" } }),
      });
    return fields;
  }

  async uploadImage(data: Uint8Array, filename: string, contentType: string): Promise<string> {
    this.uploads.push({ filename, contentType, size: data.length });
    return `tutti-${this.uploads.length}.jpg`;
  }

  async categories(): Promise<Category[]> {
    return [
      { id: "toys", label: "Spielzeug" },
      {
        id: "household",
        label: "Haushalt",
        children: [{ id: "equipmentTools", label: "Geräte & Utensilien" }],
      },
    ];
  }

  async search(query: string, opts: SearchOptions): Promise<SearchHits> {
    const all: SearchHit[] = [
      {
        id: "1",
        title: `${query} wie neu`,
        priceText: "40.-",
        category: "equipmentTools",
        categoryLabel: "Geräte & Utensilien",
        postcode: "8640",
        location: "Rapperswil SG",
        timestamp: "2026-12-07T21:12:32+01:00",
      },
      { id: "2", title: `${query} gross`, priceText: "1'200.-" },
      { id: "3", title: `${query} Zylinder`, priceText: "Gratis" },
      { id: "4", title: `${query} Set`, priceText: "60.-" },
      { id: "5", title: `${query} Tausch`, priceText: "Auf Anfrage" },
      ...this.saved.map((_, i) => ({ id: String(90000001 + i), title: "own", priceText: "999.-" })),
    ];
    return { total: all.length, hits: all.slice(0, opts.limit) };
  }

  async save(values: ListingFormValues): Promise<string> {
    this.saved.push(values);
    return String(90000000 + this.saved.length);
  }

  async ping(): Promise<void> {}
}

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const s: Server = createServer();
    s.listen(0, "127.0.0.1", () => {
      const { port } = s.address() as AddressInfo;
      s.close(() => resolve(port));
    });
  });
}

export interface Harness {
  base: string;
  config: Config;
  app: App;
  tutti: FakeTutti;
  close(): Promise<void>;
}

export const CIMD_ID = "https://claude.ai/oauth/mcp-oauth-client-metadata";
export const CIMD_REDIRECT = "https://claude.ai/api/mcp/auth_callback";
/** Fake CIMD documents: the good one, and one that lists a foreign redirect. */
export const fakeMetadata = async (url: string): Promise<unknown> => {
  if (url === CIMD_ID)
    return {
      client_id: url,
      client_name: "Claude",
      redirect_uris: [CIMD_REDIRECT],
      token_endpoint_auth_method: "none",
    };
  if (url === "https://claude.ai/evil")
    return { client_id: url, redirect_uris: ["https://evil.example/cb"] };
  throw new Error("404");
};

export async function startServer(env: Record<string, string> = {}): Promise<Harness> {
  const port = await freePort();
  const dir = mkdtempSync(join(tmpdir(), "tutti-mcp-"));
  const config = loadConfig({
    TUTTI_MCP_DEV: "1",
    TUTTI_MCP_PUBLIC_URL: `http://localhost:${port}`,
    TUTTI_MCP_DATA_DIR: dir,
    TUTTI_MCP_ADMIN_PASSWORD: "correct horse",
    TUTTI_MCP_STATIC_TOKEN: "static-test-token",
    TUTTI_MCP_DEFAULT_POSTAL_CODE: "8001",
    ...env,
  });
  const db = openDb(config.dbPath);
  const tutti = new FakeTutti();
  const app = createApp(config, db, tutti, { fetchClientMetadata: fakeMetadata });
  const server = app.app.listen(port, "127.0.0.1");
  await new Promise<void>((r) => server.once("listening", () => r()));
  return {
    base: `http://localhost:${port}`,
    config,
    app,
    tutti,
    close: async () => {
      await new Promise<void>((r) => server.close(() => r()));
      db.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export async function mcpClient(base: string, token: string): Promise<Client> {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", base), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}

export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

/** Parse the JSON payload of a tool result. */
export function payload(result: unknown): Record<string, any> {
  const r = result as { content: { type: string; text: string }[] };
  return JSON.parse(r.content[0]?.text ?? "{}");
}

/** Run the whole OAuth flow (DCR, consent, token) and return the token response. */
export async function oauthLogin(
  base: string,
  opts: { allowPublish?: boolean; password?: string } = {},
): Promise<{ status: number; tokens?: any; clientId: string; location?: string }> {
  const redirect = "http://localhost:9999/callback";
  const reg = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      redirect_uris: [redirect],
      client_name: "Test Client",
      token_endpoint_auth_method: "none",
    }),
  });
  const client = (await reg.json()) as { client_id: string };
  const { verifier, challenge } = pkce();
  const q = new URLSearchParams({
    response_type: "code",
    client_id: client.client_id,
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "xyz",
    scope: "listings.draft listings.publish",
    resource: `${base}/mcp`,
  });
  const page = await (await fetch(`${base}/authorize?${q}`)).text();
  const requestId = /name="request_id" value="([^"]+)"/.exec(page)?.[1] ?? "";
  const form = new URLSearchParams({
    request_id: requestId,
    password: opts.password ?? "correct horse",
    action: "allow",
  });
  if (opts.allowPublish !== false) form.set("allow_publish", "on");
  const consent = await fetch(`${base}/consent`, {
    method: "POST",
    body: form,
    redirect: "manual",
  });
  const location = consent.headers.get("location") ?? undefined;
  if (consent.status !== 302 || !location?.startsWith(redirect))
    return { status: consent.status, clientId: client.client_id, location };
  const url = new URL(location);
  const tok = await fetch(`${base}/token`, {
    method: "POST",
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: url.searchParams.get("code") ?? "",
      code_verifier: verifier,
      client_id: client.client_id,
      redirect_uri: redirect,
      resource: `${base}/mcp`,
    }),
  });
  return { status: tok.status, tokens: await tok.json(), clientId: client.client_id, location };
}
