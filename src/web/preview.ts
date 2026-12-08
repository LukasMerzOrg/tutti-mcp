import express, { type Request, type Response, type Router } from "express";
import { type Draft, DraftError, type DraftService, listingUrl } from "../drafts/service.js";
import { log } from "../log.js";
import { e, errorPage, page } from "./html.js";

const CONDITION_FALLBACK: Record<string, string> = {
  new: "Neu",
  used: "Gebraucht",
  defective: "Defekt",
};

/** Swiss price format: 1’200.–, 12.50, or "Gratis". */
export function formatPrice(price: number): string {
  if (price === 0) return "Gratis";
  const [int = "0", dec] = price.toFixed(2).split(".");
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, "’");
  return `CHF ${grouped}.${dec === "00" ? "–" : dec}`;
}

function formatDate(ms: number): string {
  return new Date(ms).toLocaleDateString("de-CH", {
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    timeZone: "Europe/Zurich",
  });
}

const CSS = `
.banner { border-radius:12px; padding:12px 16px; margin-bottom:16px; font-weight:600; }
.banner.draft { background:var(--warnbg); color:var(--warn); border:1px solid #fedf89; }
.banner.done { background:var(--okbg); color:var(--ok); border:1px solid #abefc6; }
.banner small { display:block; font-weight:400; color:var(--muted); }
.grid { display:grid; grid-template-columns: minmax(0, 3fr) minmax(0, 2fr); gap:16px; }
@media (max-width: 760px) { .grid { grid-template-columns: 1fr; } }
.gallery .main { aspect-ratio: 4/3; background:#e9e9ee; border-radius:12px; overflow:hidden; display:flex; align-items:center; justify-content:center; color:var(--muted); }
.gallery .main img { width:100%; height:100%; object-fit:contain; background:#111; }
.thumbs { display:flex; gap:8px; margin-top:8px; overflow-x:auto; }
.thumbs a { flex:0 0 72px; height:72px; border-radius:8px; overflow:hidden; border:2px solid transparent; }
.thumbs a:target, .thumbs a:hover { border-color:var(--accent); }
.thumbs img { width:100%; height:100%; object-fit:cover; display:block; }
.price { font-size:1.9rem; font-weight:800; margin:4px 0 12px; }
.crumbs { font-size:.85rem; color:var(--muted); margin-bottom:6px; }
.meta { color:var(--muted); font-size:.9rem; display:flex; gap:12px; flex-wrap:wrap; }
.desc { white-space:pre-wrap; overflow-wrap:anywhere; }
table.details { width:100%; border-collapse:collapse; }
table.details td { padding:8px 0; border-bottom:1px solid var(--line); vertical-align:top; }
table.details td:first-child { color:var(--muted); width:45%; }
.contact button { width:100%; margin-top:8px; }
.contact button[disabled] { opacity:.55; cursor:not-allowed; }
.check { border-radius:8px; padding:10px 12px; margin:0; }
.check.ok { background:var(--okbg); color:var(--ok); }
.check.bad { background:var(--errbg); color:var(--err); }
.check.skip { background:var(--warnbg); color:var(--warn); }
.check ul { margin:6px 0 0; padding-left:20px; }
.photos { display:flex; gap:12px; flex-wrap:wrap; }
.photos figure { margin:0; width:120px; }
.photos img { width:120px; height:90px; object-fit:cover; border-radius:8px; display:block; }
.photos figcaption { white-space:nowrap; gap:4px; display:flex; justify-content:space-between; align-items:center; font-size:.8rem; color:var(--muted); margin-top:4px; }
`;

function render(draft: Draft, svc: DraftService, notice?: string, problem?: string): string {
  const { data, row, images } = draft;
  const v = draft.validation;
  const base = `/p/${row.preview_key}`;
  const opt = (field: string, value: string) =>
    v?.option_labels[field]?.[value] ??
    (field === "field:itemCondition" ? CONDITION_FALLBACK[value] : undefined) ??
    value;
  const category = v?.option_labels.listingType?.[data.category] ?? data.category;

  const details: [string, string][] = [];
  if (data.condition)
    details.push([
      v?.labels["field:itemCondition"] ?? "Zustand",
      opt("field:itemCondition", data.condition),
    ]);
  if (data.shipping_available !== undefined)
    details.push([
      v?.labels["field:shippingAvailable"] ?? "Versand",
      v?.option_labels["field:shippingAvailable"]?.[String(data.shipping_available)] ??
        (data.shipping_available ? "Versand möglich" : "Nur Abholung"),
    ]);
  for (const [k, val] of Object.entries(data.fields ?? {}))
    details.push([v?.labels[`field:${k}`] ?? k, opt(`field:${k}`, val)]);

  const published = row.status === "published" && row.listing_id;
  const banner = published
    ? `<div class="banner done">Veröffentlicht auf tutti.ch am ${e(formatDate(row.published_at ?? row.updated_at))}
         <small><a href="${e(listingUrl(row.listing_id as string))}" rel="noreferrer">Inserat auf tutti.ch öffnen →</a></small></div>`
    : `<div class="banner draft">Vorschau – dieses Inserat ist noch nicht veröffentlicht
         <small>Entwurf ${e(row.id)} · Version ${row.revision}${row.status === "publishing" ? " · wird gerade veröffentlicht…" : ""}. Es geht erst online, wenn du es Claude ausdrücklich bestätigst.</small></div>`;

  const main = images[0]
    ? `<img id="main" src="${base}/img/${images[0].position}" alt="Foto 1">`
    : `<span>Keine Fotos</span>`;
  const thumbs =
    images.length > 1
      ? `<div class="thumbs">${images
          .map(
            (i) =>
              `<a href="${base}/img/${i.position}" target="_blank" rel="noreferrer"><img src="${base}/img/${i.position}" alt="Foto ${i.position}"></a>`,
          )
          .join("")}</div>`
      : "";

  let check: string;
  if (!v) check = `<p class="check skip">Noch nicht von tutti geprüft.</p>`;
  else if (v.skipped) check = `<p class="check skip">Nicht von tutti geprüft: ${e(v.skipped)}</p>`;
  else if (v.ok) check = `<p class="check ok">tutti hat den Entwurf geprüft: keine Fehler.</p>`;
  else
    check = `<div class="check bad">tutti meldet Probleme:<ul>${v.errors
      .map((x) => `<li><strong>${e(x.label || x.field)}</strong>: ${e(x.message)}</li>`)
      .join("")}</ul></div>`;
  if (row.status === "draft" && !images.length)
    check += `<p class="check skip" style="margin-top:8px">Tipp: Inserate mit Fotos verkaufen sich deutlich besser.</p>`;

  const editable = row.status === "draft";
  const max = svc.maxImages;
  const photos = editable
    ? `<div class="card"><h2>Fotos (${images.length}/${max})</h2>
  ${notice ? `<p class="check ok">${e(notice)}</p>` : ""}${problem ? `<p class="err">${e(problem)}</p>` : ""}
  <div class="photos">${images
    .map(
      (
        i,
      ) => `<figure><img src="${base}/img/${i.position}" alt="Foto ${i.position}"><figcaption>Foto ${i.position}
      <form method="post" action="${base}/images/${i.position}/delete"><button class="small secondary" type="submit">Entfernen</button></form></figcaption></figure>`,
    )
    .join("")}</div>
  ${
    images.length < max
      ? `<form method="post" action="${base}/images" enctype="multipart/form-data">
    <label for="files">Fotos hinzufügen (JPEG, PNG oder WebP, max. ${Math.round(svc.maxImageBytes / 1024 / 1024)} MB)</label>
    <input id="files" type="file" name="images" accept="image/jpeg,image/png,image/webp" multiple required>
    <div class="row"><button type="submit">Hochladen</button></div></form>`
      : ""
  }
  <p class="muted">Nach dem Ändern der Fotos sag Claude, dass es den Entwurf neu laden soll: die vorherige Bestätigung gilt dann nicht mehr.</p></div>`
    : "";

  return `${banner}
<div class="grid">
  <div>
    <div class="gallery"><div class="main">${main}</div>${thumbs}</div>
    <div class="card" style="margin-top:16px">
      <div class="crumbs">${e(category)}</div>
      <h1>${e(data.title)}</h1>
      <div class="meta"><span>${e(data.postal_code)}</span><span>${e(formatDate(row.created_at))}</span></div>
    </div>
    <div class="card"><h2>Beschreibung</h2><div class="desc">${e(data.description)}</div></div>
  </div>
  <div>
    <div class="card contact">
      <div class="price">${e(formatPrice(data.price))}</div>
      <div class="meta"><span>PLZ ${e(data.postal_code)}</span></div>
      <button disabled>Nachricht senden</button>
    </div>
    ${details.length ? `<div class="card"><h2>Details</h2><table class="details">${details.map(([k, val]) => `<tr><td>${e(k)}</td><td>${e(val)}</td></tr>`).join("")}</table></div>` : ""}
    <div class="card"><h2>Prüfung</h2>${check}</div>
  </div>
</div>
${photos}`;
}

async function readFiles(req: Request): Promise<Uint8Array[]> {
  const body = req.body as Buffer | undefined;
  if (!Buffer.isBuffer(body) || body.length === 0) return [];
  const request = new globalThis.Request("http://local/upload", {
    method: "POST",
    headers: { "content-type": String(req.headers["content-type"] ?? "") },
    body: new Uint8Array(body),
  });
  const form = await request.formData();
  const files: Uint8Array[] = [];
  for (const value of form.getAll("images")) {
    if (typeof value === "string") continue;
    const bytes = new Uint8Array(await value.arrayBuffer());
    if (bytes.length) files.push(bytes);
  }
  return files;
}

/** The public, unlisted preview page: `/p/<preview_key>`. The key is the only credential. */
export function previewRouter(svc: DraftService): Router {
  const r = express.Router();

  const find = (req: Request, res: Response): Draft | undefined => {
    const draft = svc.byPreviewKey(String(req.params.key ?? ""));
    if (!draft) errorPage(res, "Nicht gefunden", "Diesen Entwurf gibt es nicht (mehr).", 404);
    return draft;
  };

  r.get("/p/:key", (req, res) => {
    const draft = find(req, res);
    if (!draft) return;
    const notice = typeof req.query.ok === "string" ? req.query.ok : undefined;
    const problem = typeof req.query.err === "string" ? req.query.err : undefined;
    page(res, {
      title: `Vorschau: ${draft.data.title}`,
      body: render(draft, svc, notice?.slice(0, 200), problem?.slice(0, 200)),
      css: CSS,
    });
  });

  r.get("/p/:key/img/:pos", (req, res) => {
    const draft = find(req, res);
    if (!draft) return;
    const img = draft.images.find((i) => i.position === Number(req.params.pos));
    if (!img) {
      res.status(404).end();
      return;
    }
    res.setHeader("Content-Type", img.content_type);
    res.setHeader("Cache-Control", "private, max-age=300");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Content-Security-Policy", "default-src 'none'; sandbox");
    res.send(svc.readImage(img));
  });

  const back = (res: Response, key: string, kind: "ok" | "err", msg: string) =>
    res.redirect(303, `/p/${key}?${kind}=${encodeURIComponent(msg)}`);

  r.post(
    "/p/:key/images",
    express.raw({
      type: "multipart/form-data",
      limit: svc.maxImageBytes * svc.maxImages + 64 * 1024,
    }),
    async (req, res) => {
      const draft = find(req, res);
      if (!draft) return;
      const key = draft.row.preview_key;
      // Scripts (curl from Claude's code sandbox) get JSON; browsers get redirected back.
      const wantsJson = !req.accepts("html");
      try {
        const files = await readFiles(req);
        if (!files.length) {
          if (wantsJson) {
            res.status(400).json({ error: "invalid_input", message: 'No file in field "images".' });
            return;
          }
          return back(res, key, "err", "Keine Datei ausgewählt.");
        }
        let current = draft;
        for (const f of files) current = svc.addUploadedImage(draft.row.id, f);
        log.info("draft.images_uploaded", { draft: draft.row.id, count: files.length });
        if (wantsJson) {
          res.json({
            added: files.length,
            images: current.images.length,
            next_step: "Call get_listing_draft for a fresh preview and confirm_token.",
          });
          return;
        }
        back(res, key, "ok", `${files.length} Foto(s) hinzugefügt.`);
      } catch (err) {
        const message = err instanceof DraftError ? err.message : "Upload failed.";
        if (wantsJson) {
          res.status(400).json({ error: "invalid_input", message });
          return;
        }
        back(res, key, "err", err instanceof DraftError ? err.message : "Upload fehlgeschlagen.");
      }
    },
  );

  r.post("/p/:key/images/:pos/delete", (req, res) => {
    const draft = find(req, res);
    if (!draft) return;
    try {
      svc.removeImageAt(draft.row.id, Number(req.params.pos));
      back(res, draft.row.preview_key, "ok", "Foto entfernt.");
    } catch (err) {
      back(res, draft.row.preview_key, "err", err instanceof DraftError ? err.message : "Fehler.");
    }
  });

  // Upload too large etc.
  r.use("/p/:key", (err: unknown, req: Request, res: Response, _next: express.NextFunction) => {
    const status = (err as { status?: number }).status;
    if (status === 413)
      return back(res, String(req.params.key), "err", "Die Dateien sind zu gross.");
    errorPage(res, "Fehler", "Die Anfrage konnte nicht verarbeitet werden.", status ?? 500);
  });

  return r;
}
