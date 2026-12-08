import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Runtime configuration, read from environment variables (each secret also accepts `<NAME>_FILE`). */
export interface Config {
  /** Public HTTPS URL without trailing slash, e.g. https://tutti.example.com. OAuth issuer. */
  publicUrl: URL;
  /** `<publicUrl>/mcp`: the protected resource. */
  resourceUrl: URL;
  dataDir: string;
  dbPath: string;
  imageDir: string;
  port: number;
  adminPassword?: string;
  staticToken?: string;
  /** tutti session token (`X-Tutti-Auth`). Alternatively a session JSON file. */
  tuttiToken?: string;
  tuttiSessionFile: string;
  tuttiBaseUrl?: string;
  defaultPostalCode?: string;
  maxImages: number;
  maxImageBytes: number;
  extraRedirectHosts: string[];
  allowedOrigins: string[];
  dev: boolean;
}

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>;

function secret(env: Env, name: string): string | undefined {
  const direct = env[name];
  if (direct) return direct;
  const file = env[`${name}_FILE`];
  if (file) return readFileSync(file, "utf8").trim() || undefined;
  return undefined;
}

function list(value: string | undefined): string[] {
  return (value ?? "")
    .split(/[,\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function int(value: string | undefined, fallback: number, name: string): number {
  if (value === undefined || value === "") return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) throw new ConfigError(`${name} must be a positive integer.`);
  return n;
}

export function loadConfig(env: Env = process.env): Config {
  const dev = env.TUTTI_MCP_DEV === "1";
  const rawUrl =
    env.TUTTI_MCP_PUBLIC_URL ?? (dev ? `http://localhost:${env.PORT ?? 8080}` : undefined);
  if (!rawUrl)
    throw new ConfigError("TUTTI_MCP_PUBLIC_URL is required (e.g. https://tutti.example.com).");
  let publicUrl: URL;
  try {
    publicUrl = new URL(rawUrl.replace(/\/+$/, ""));
  } catch {
    throw new ConfigError(`TUTTI_MCP_PUBLIC_URL is not a valid URL: ${rawUrl}`);
  }
  if (publicUrl.protocol !== "https:" && !dev)
    throw new ConfigError(
      "TUTTI_MCP_PUBLIC_URL must be https (set TUTTI_MCP_DEV=1 for local testing).",
    );
  if (publicUrl.pathname !== "/" || publicUrl.search || publicUrl.hash)
    throw new ConfigError("TUTTI_MCP_PUBLIC_URL must be an origin without a path.");

  const dataDir = env.TUTTI_MCP_DATA_DIR ?? (dev ? "./data" : "/data");
  const postal = env.TUTTI_MCP_DEFAULT_POSTAL_CODE?.trim();
  if (postal && !/^\d{4}$/.test(postal))
    throw new ConfigError("TUTTI_MCP_DEFAULT_POSTAL_CODE must be a 4-digit Swiss postal code.");

  return {
    publicUrl,
    resourceUrl: new URL("/mcp", publicUrl),
    dataDir,
    dbPath: env.TUTTI_MCP_DB ?? join(dataDir, "tutti-mcp.db"),
    imageDir: join(dataDir, "images"),
    port: int(env.PORT, 8080, "PORT"),
    adminPassword: secret(env, "TUTTI_MCP_ADMIN_PASSWORD"),
    staticToken: secret(env, "TUTTI_MCP_STATIC_TOKEN"),
    tuttiToken: secret(env, "TUTTI_TOKEN"),
    tuttiSessionFile: env.TUTTI_SESSION_FILE ?? join(dataDir, "tutti-session.json"),
    tuttiBaseUrl: env.TUTTI_API_BASE_URL || undefined,
    defaultPostalCode: postal || undefined,
    maxImages: int(env.TUTTI_MCP_MAX_IMAGES, 5, "TUTTI_MCP_MAX_IMAGES"),
    maxImageBytes: int(env.TUTTI_MCP_MAX_IMAGE_MB, 10, "TUTTI_MCP_MAX_IMAGE_MB") * 1024 * 1024,
    extraRedirectHosts: list(env.TUTTI_MCP_REDIRECT_HOSTS).map((h) => h.toLowerCase()),
    allowedOrigins: list(env.TUTTI_MCP_ALLOWED_ORIGINS).map((o) => o.replace(/\/+$/, "")),
    dev,
  };
}

export const SCOPES = {
  draft: "listings.draft",
  publish: "listings.publish",
} as const;
export const ALL_SCOPES = [SCOPES.draft, SCOPES.publish];
