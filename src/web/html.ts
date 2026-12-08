import type { Response } from "express";

/** HTML-escape a value for text and attribute context. */
export function e(value: unknown): string {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const BASE_CSS = `
:root { color-scheme: light; --fg:#1d1d1f; --muted:#6b6b72; --line:#e4e4e8; --bg:#f5f5f7; --card:#fff; --accent:#0a6cff; --warn:#b54708; --warnbg:#fffaeb; --err:#b42318; --errbg:#fef3f2; --ok:#067647; --okbg:#ecfdf3; }
* { box-sizing: border-box; }
body { margin:0; font:16px/1.5 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; color:var(--fg); background:var(--bg); }
main { max-width: 980px; margin: 0 auto; padding: 16px; }
.card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:20px; margin-bottom:16px; }
h1 { font-size:1.5rem; line-height:1.25; margin:0 0 8px; }
h2 { font-size:1.1rem; margin:0 0 12px; }
.muted { color:var(--muted); }
.err { color:var(--err); background:var(--errbg); border-radius:8px; padding:8px 12px; }
label { display:block; font-weight:600; margin:12px 0 4px; }
input[type=password], input[type=file] { width:100%; padding:10px; border:1px solid var(--line); border-radius:8px; font:inherit; background:#fff; }
button, .btn { display:inline-block; font:inherit; font-weight:600; padding:10px 18px; border-radius:8px; border:1px solid var(--accent); background:var(--accent); color:#fff; cursor:pointer; text-decoration:none; }
button.secondary, .btn.secondary { background:#fff; color:var(--fg); border-color:var(--line); }
button.small { padding:4px 10px; font-size:.85rem; }
.row { display:flex; gap:8px; margin-top:16px; flex-wrap:wrap; }
code { background:var(--bg); padding:1px 5px; border-radius:4px; }
`;

export function page(
  res: Response,
  opts: { title: string; body: string; status?: number; css?: string },
): void {
  res.status(opts.status ?? 200);
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'; base-uri 'none'",
  );
  res.send(`<!doctype html>
<html lang="de"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${e(opts.title)}</title><style>${BASE_CSS}${opts.css ?? ""}</style></head>
<body><main>${opts.body}</main></body></html>`);
}

export function errorPage(res: Response, title: string, message: string, status = 400): void {
  page(res, {
    title,
    status,
    body: `<div class="card"><h1>${e(title)}</h1><p>${e(message)}</p></div>`,
  });
}
