#!/usr/bin/env node
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { ConfigError, loadConfig } from "./config.js";
import { openDb } from "./db.js";
import { log } from "./log.js";
import { createApp } from "./server.js";
import { buildSession, TuttiApiGateway } from "./tutti/gateway.js";

function main(): void {
  if (process.argv[2] === "gen-token") {
    process.stdout.write(`${randomBytes(32).toString("base64url")}\n`);
    return;
  }

  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig();
  } catch (err) {
    if (err instanceof ConfigError) {
      process.stderr.write(`tutti-mcp: ${err.message}\n`);
      process.exit(2);
    }
    throw err;
  }
  mkdirSync(config.imageDir, { recursive: true });
  const db = openDb(config.dbPath);
  const session = buildSession(config, db);
  const tutti = new TuttiApiGateway(session, config.tuttiBaseUrl);
  if (!config.adminPassword)
    log.warn("config.no_admin_password", {
      hint: "Set TUTTI_MCP_ADMIN_PASSWORD; OAuth consent is impossible without it.",
    });
  if (!tutti.configured)
    log.warn("config.no_tutti_token", {
      hint: "Set TUTTI_TOKEN; drafts work but cannot be validated or published.",
    });

  const { app } = createApp(config, db, tutti);
  const server = app.listen(config.port, () => {
    log.info("listening", {
      port: config.port,
      public_url: config.publicUrl.href,
      mcp: config.resourceUrl.href,
      tutti: tutti.configured ? "configured" : "not_configured",
    });
  });
  const stop = () => {
    server.close(() => {
      db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(0), 5000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main();
