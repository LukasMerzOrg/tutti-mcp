import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_clients (
  client_id  TEXT PRIMARY KEY,
  info       TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_codes (
  code_hash      TEXT PRIMARY KEY,
  client_id      TEXT NOT NULL,
  redirect_uri   TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scope          TEXT NOT NULL,
  resource       TEXT,
  expires_at     INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('access', 'refresh')),
  family     TEXT NOT NULL,
  client_id  TEXT NOT NULL,
  scope      TEXT NOT NULL,
  resource   TEXT,
  expires_at INTEGER NOT NULL,
  used       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS oauth_tokens_family ON oauth_tokens(family);
CREATE TABLE IF NOT EXISTS drafts (
  id           TEXT PRIMARY KEY,
  preview_key  TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('draft', 'publishing', 'published')),
  data         TEXT NOT NULL,
  validation   TEXT,
  revision     INTEGER NOT NULL DEFAULT 1,
  listing_id   TEXT,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  published_at INTEGER
);
CREATE TABLE IF NOT EXISTS draft_images (
  id             TEXT PRIMARY KEY,
  draft_id       TEXT NOT NULL REFERENCES drafts(id) ON DELETE CASCADE,
  position       INTEGER NOT NULL,
  content_type   TEXT NOT NULL,
  sha256         TEXT NOT NULL,
  size           INTEGER NOT NULL,
  tutti_filename TEXT,
  created_at     INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS draft_images_draft ON draft_images(draft_id, position);
CREATE TABLE IF NOT EXISTS audit (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  at        INTEGER NOT NULL,
  action    TEXT NOT NULL,
  draft_id  TEXT,
  client_id TEXT,
  result    TEXT NOT NULL,
  detail    TEXT
);
`;

export type Db = DatabaseSync;

export function openDb(path: string): Db {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.exec(SCHEMA);
  return db;
}

export function getSetting(db: Db, key: string): string | undefined {
  const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as
    | { value: string }
    | undefined;
  return row?.value;
}

export function setSetting(db: Db, key: string, value: string): void {
  db.prepare(
    "INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

export function audit(
  db: Db,
  entry: { action: string; draftId?: string; clientId?: string; result: string; detail?: string },
): void {
  db.prepare(
    "INSERT INTO audit (at, action, draft_id, client_id, result, detail) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(
    Date.now(),
    entry.action,
    entry.draftId ?? null,
    entry.clientId ?? null,
    entry.result,
    entry.detail ?? null,
  );
  // 90 days of retention.
  db.prepare("DELETE FROM audit WHERE at < ?").run(Date.now() - 90 * 24 * 3600 * 1000);
}
