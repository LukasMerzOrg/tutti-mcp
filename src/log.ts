/** JSON-lines logger. Never log listing text, tokens or tutti credentials. */
type Fields = Record<string, unknown>;

function write(level: string, msg: string, fields?: Fields): void {
  if (process.env.TUTTI_MCP_QUIET === "1" && level !== "error") return;
  const line = JSON.stringify({ t: new Date().toISOString(), level, msg, ...fields });
  if (level === "error" || level === "warn") process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
}

export const log = {
  info: (msg: string, fields?: Fields) => write("info", msg, fields),
  warn: (msg: string, fields?: Fields) => write("warn", msg, fields),
  error: (msg: string, fields?: Fields) => write("error", msg, fields),
};
