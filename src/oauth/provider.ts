import type { OAuthRegisteredClientsStore } from "@modelcontextprotocol/sdk/server/auth/clients.js";
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTargetError,
  InvalidTokenError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from "@modelcontextprotocol/sdk/server/auth/provider.js";
import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Response } from "express";
import { ALL_SCOPES, type Config, SCOPES } from "../config.js";
import { randomId, randomToken, safeEqual, sha256 } from "../crypto.js";
import type { Db } from "../db.js";
import { fetchPublic } from "../drafts/images.js";
import { log } from "../log.js";
import type { ConsentPages } from "./consent.js";

export const ACCESS_TTL_S = 3600;
export const REFRESH_TTL_S = 30 * 24 * 3600;
const CODE_TTL_S = 300;

/** claude.ai / claude.com callbacks over HTTPS, loopback over HTTP (Desktop, Code), plus configured hosts. */
export function redirectAllowed(uri: string, config: Pick<Config, "extraRedirectHosts">): boolean {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return false;
  }
  if (u.hash) return false;
  const host = u.hostname.toLowerCase();
  if (u.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(host);
  if (u.protocol !== "https:") return false;
  return ["claude.ai", "claude.com", ...config.extraRedirectHosts].includes(host);
}

/** Normalize a requested scope list to the scopes this server knows; empty means all. */
export function normalizeScopes(scopes: string[] | undefined): string[] {
  const known = (scopes ?? []).filter((s) => (ALL_SCOPES as string[]).includes(s));
  if (known.length === 0) return [...ALL_SCOPES];
  // Publishing implies drafting.
  const set = new Set([...known, SCOPES.draft]);
  return ALL_SCOPES.filter((s) => set.has(s));
}

/** Fetches a Client ID Metadata Document; injectable for tests. */
export type MetadataFetcher = (url: string) => Promise<unknown>;

const CIMD_TTL_MS = 24 * 3600 * 1000;

export async function fetchClientMetadata(url: string): Promise<unknown> {
  const bytes = await fetchPublic(url, 64 * 1024);
  return JSON.parse(Buffer.from(bytes).toString("utf8"));
}

/** CIMD client ids are https URLs with a path (draft-ietf-oauth-client-id-metadata-document). */
export function isMetadataClientId(clientId: string): boolean {
  try {
    const u = new URL(clientId);
    return u.protocol === "https:" && u.pathname !== "/" && !u.hash && !u.username;
  } catch {
    return false;
  }
}

class ClientsStore implements OAuthRegisteredClientsStore {
  private readonly cimdCache = new Map<
    string,
    { client: OAuthClientInformationFull; at: number }
  >();

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly fetchMetadata: MetadataFetcher,
  ) {}

  async getClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    if (isMetadataClientId(clientId)) return this.metadataClient(clientId);
    const row = this.db
      .prepare("SELECT info FROM oauth_clients WHERE client_id = ?")
      .get(clientId) as { info: string } | undefined;
    return row ? (JSON.parse(row.info) as OAuthClientInformationFull) : undefined;
  }

  /** Resolve a CIMD client: fetch its document, check it names itself and uses allowed redirects. */
  private async metadataClient(clientId: string): Promise<OAuthClientInformationFull | undefined> {
    const cached = this.cimdCache.get(clientId);
    if (cached && Date.now() - cached.at < CIMD_TTL_MS) return cached.client;
    let doc: Record<string, unknown>;
    try {
      doc = (await this.fetchMetadata(clientId)) as Record<string, unknown>;
    } catch (err) {
      log.warn("oauth.cimd_fetch_failed", {
        client_id: clientId,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
    const uris = Array.isArray(doc?.redirect_uris) ? doc.redirect_uris.map(String) : [];
    const method = doc?.token_endpoint_auth_method ?? "none";
    if (
      doc?.client_id !== clientId ||
      uris.length === 0 ||
      !uris.every((u) => redirectAllowed(u, this.config)) ||
      method !== "none"
    ) {
      log.warn("oauth.cimd_rejected", { client_id: clientId });
      return undefined;
    }
    const client: OAuthClientInformationFull = {
      client_id: clientId,
      redirect_uris: uris,
      client_name: typeof doc.client_name === "string" ? doc.client_name.slice(0, 100) : undefined,
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
    };
    if (this.cimdCache.size > 100) this.cimdCache.clear();
    this.cimdCache.set(clientId, { client, at: Date.now() });
    return client;
  }

  registerClient(
    client: Omit<OAuthClientInformationFull, "client_id" | "client_id_issued_at">,
  ): OAuthClientInformationFull {
    if (!client.redirect_uris?.length)
      throw new InvalidClientMetadataError("redirect_uris is required.");
    for (const uri of client.redirect_uris)
      if (!redirectAllowed(String(uri), this.config))
        throw new InvalidClientMetadataError(`Redirect URI not allowed: ${uri}`);
    const full: OAuthClientInformationFull = {
      ...client,
      client_name: client.client_name?.slice(0, 100),
      client_id: randomId("c", 16),
      client_id_issued_at: Math.floor(Date.now() / 1000),
    };
    this.db
      .prepare("INSERT INTO oauth_clients (client_id, info, created_at) VALUES (?, ?, ?)")
      .run(full.client_id, JSON.stringify(full), Date.now());
    log.info("oauth.client_registered", { client_id: full.client_id, name: full.client_name });
    return full;
  }
}

interface TokenRow {
  token_hash: string;
  kind: "access" | "refresh";
  family: string;
  client_id: string;
  scope: string;
  resource: string | null;
  expires_at: number;
  used: number;
}

/**
 * A small OAuth 2.1 authorization server for MCP clients: the SDK's router handles
 * metadata, DCR, PKCE and request parsing; this class stores clients, codes and opaque
 * tokens (SHA-256 hashes only) in SQLite and shows the admin-password consent page.
 */
export class TuttiOAuthProvider implements OAuthServerProvider {
  readonly clientsStore: ClientsStore;

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly consent: ConsentPages,
    fetchMetadata: MetadataFetcher = fetchClientMetadata,
  ) {
    this.clientsStore = new ClientsStore(db, config, fetchMetadata);
  }

  private checkResource(resource: URL | string | undefined | null): string {
    if (!resource) return this.config.resourceUrl.href;
    const r = String(resource).replace(/\/+$/, "");
    const ok = [this.config.resourceUrl.href, this.config.publicUrl.href].map((x) =>
      x.replace(/\/+$/, ""),
    );
    if (!ok.includes(r)) throw new InvalidTargetError("Unknown resource.");
    return this.config.resourceUrl.href;
  }

  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    this.checkResource(params.resource);
    this.consent.render(res, client, params);
  }

  /** Called by the consent page after the admin password was accepted. */
  issueCode(
    clientId: string,
    params: AuthorizationParams,
    scopes: string[],
  ): { code: string; redirect: string } {
    const code = randomToken();
    this.db
      .prepare(
        "INSERT INTO oauth_codes (code_hash, client_id, redirect_uri, code_challenge, scope, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        sha256(code),
        clientId,
        params.redirectUri,
        params.codeChallenge,
        scopes.join(" "),
        this.checkResource(params.resource),
        Date.now() + CODE_TTL_S * 1000,
      );
    const url = new URL(params.redirectUri);
    url.searchParams.set("code", code);
    if (params.state !== undefined) url.searchParams.set("state", params.state);
    return { code, redirect: url.href };
  }

  private findCode(client: OAuthClientInformationFull, code: string) {
    const row = this.db
      .prepare("SELECT * FROM oauth_codes WHERE code_hash = ?")
      .get(sha256(code)) as
      | {
          client_id: string;
          redirect_uri: string;
          code_challenge: string;
          scope: string;
          resource: string | null;
          expires_at: number;
        }
      | undefined;
    if (!row || row.client_id !== client.client_id || row.expires_at < Date.now())
      throw new InvalidGrantError("The code is invalid, expired or already used.");
    return row;
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
  ): Promise<string> {
    return this.findCode(client, authorizationCode).code_challenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    authorizationCode: string,
    _codeVerifier?: string,
    redirectUri?: string,
    resource?: URL,
  ): Promise<OAuthTokens> {
    const row = this.findCode(client, authorizationCode);
    // Single use: delete before issuing.
    const deleted = this.db
      .prepare("DELETE FROM oauth_codes WHERE code_hash = ?")
      .run(sha256(authorizationCode));
    if (deleted.changes !== 1) throw new InvalidGrantError("The code was already used.");
    if (redirectUri !== undefined && redirectUri !== row.redirect_uri)
      throw new InvalidGrantError("redirect_uri does not match.");
    if (resource) this.checkResource(resource);
    return this.issueTokens(
      client.client_id,
      row.scope.split(" "),
      row.resource,
      randomId("f", 12),
    );
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
    scopes?: string[],
    resource?: URL,
  ): Promise<OAuthTokens> {
    const row = this.db
      .prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'")
      .get(sha256(refreshToken)) as TokenRow | undefined;
    if (!row || row.client_id !== client.client_id || row.expires_at < Date.now())
      throw new InvalidGrantError("The refresh token is invalid or expired.");
    if (row.used) {
      // Reuse of a rotated refresh token: revoke the whole family.
      this.db.prepare("DELETE FROM oauth_tokens WHERE family = ?").run(row.family);
      log.warn("oauth.refresh_reuse", { client_id: client.client_id });
      throw new InvalidGrantError("The refresh token is invalid or expired.");
    }
    if (resource) this.checkResource(resource);
    const granted = row.scope.split(" ");
    const narrowed = scopes?.length ? granted.filter((s) => scopes.includes(s)) : granted;
    this.db.prepare("UPDATE oauth_tokens SET used = 1 WHERE token_hash = ?").run(row.token_hash);
    // Old access tokens of this family stay valid until they expire (max 1h).
    return this.issueTokens(client.client_id, narrowed, row.resource, row.family);
  }

  private issueTokens(
    clientId: string,
    scopes: string[],
    resource: string | null,
    family: string,
  ): OAuthTokens {
    const access = randomToken();
    const refresh = randomToken();
    const now = Date.now();
    const insert = this.db.prepare(
      "INSERT INTO oauth_tokens (token_hash, kind, family, client_id, scope, resource, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    );
    const scope = scopes.join(" ");
    insert.run(
      sha256(access),
      "access",
      family,
      clientId,
      scope,
      resource,
      now + ACCESS_TTL_S * 1000,
    );
    insert.run(
      sha256(refresh),
      "refresh",
      family,
      clientId,
      scope,
      resource,
      now + REFRESH_TTL_S * 1000,
    );
    this.db.prepare("DELETE FROM oauth_tokens WHERE expires_at < ?").run(now);
    this.db.prepare("DELETE FROM oauth_codes WHERE expires_at < ?").run(now);
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: ACCESS_TTL_S,
      refresh_token: refresh,
      scope,
    };
  }

  async verifyAccessToken(token: string): Promise<AuthInfo> {
    if (this.config.staticToken && safeEqual(token, this.config.staticToken)) {
      return {
        token,
        clientId: "static-token",
        scopes: [...ALL_SCOPES],
        // The SDK requires an expiry; a static token is valid until it is changed.
        expiresAt: Math.floor(Date.now() / 1000) + 24 * 3600,
        resource: this.config.resourceUrl,
      };
    }
    const row = this.db
      .prepare("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'access'")
      .get(sha256(token)) as TokenRow | undefined;
    if (!row || row.expires_at < Date.now())
      throw new InvalidTokenError("Invalid or expired token.");
    return {
      token,
      clientId: row.client_id,
      scopes: row.scope.split(" ").filter(Boolean),
      expiresAt: Math.floor(row.expires_at / 1000),
      resource: new URL(row.resource ?? this.config.resourceUrl.href),
    };
  }

  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest,
  ): Promise<void> {
    const row = this.db
      .prepare("SELECT family, client_id FROM oauth_tokens WHERE token_hash = ?")
      .get(sha256(request.token)) as { family: string; client_id: string } | undefined;
    if (row && row.client_id === client.client_id)
      this.db.prepare("DELETE FROM oauth_tokens WHERE family = ?").run(row.family);
  }

  revokeAll(): void {
    this.db.exec("DELETE FROM oauth_tokens; DELETE FROM oauth_codes;");
  }
}
