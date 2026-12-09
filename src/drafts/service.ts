import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config.js";
import { hmac, randomId, randomToken, safeEqual, sha256 } from "../crypto.js";
import { audit, type Db, getSetting, setSetting } from "../db.js";
import { log } from "../log.js";
import {
  type Category,
  GatewayError,
  type ListingFormField,
  type ListingFormValues,
  type SearchHits,
  type SearchOptions,
  type TuttiGateway,
} from "../tutti/gateway.js";
import {
  decodeBase64Image,
  extensionFor,
  fetchImage,
  ImageError,
  sniffImageType,
} from "./images.js";

export const CONFIRM_TTL_MS = 30 * 60 * 1000;

export type ErrorCode =
  | "not_found"
  | "invalid_input"
  | "invalid_state"
  | "token_mismatch"
  | "validation_failed"
  | "not_configured"
  | "unauthorized"
  | "rejected"
  | "backend_unavailable";

/** A structured tool error: code from a fixed set, a message and an optional hint. */
export class DraftError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
    readonly hint?: string,
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/** Listing content as Claude provides it. Mirrors tutti-api's NewListing. */
export interface DraftData {
  category: string;
  title: string;
  description: string;
  /** CHF; 0 means free ("gratis"). */
  price: number;
  postal_code: string;
  condition?: string;
  shipping_available?: boolean;
  /** Other category-specific fields, keyed without the "field:" prefix. */
  fields?: Record<string, string>;
}

export type ImageInput = { url: string } | { data: string; filename?: string };

export interface FieldProblem {
  field: string;
  label: string;
  message: string;
}

export interface Validation {
  checked_at: string;
  ok: boolean;
  /** Set when tutti could not be asked (no token, unreachable). */
  skipped?: string;
  errors: FieldProblem[];
  /** Mandatory category fields with no value yet (subset of errors, for convenience). */
  missing_fields?: { field: string; label: string; options?: string[] }[];
  /** Labels from tutti's form for the preview: field name -> label, and option labels. */
  labels: Record<string, string>;
  option_labels: Record<string, Record<string, string>>;
}

export interface DraftImageRow {
  id: string;
  draft_id: string;
  position: number;
  content_type: string;
  sha256: string;
  size: number;
  tutti_filename: string | null;
}

export interface DraftRow {
  id: string;
  preview_key: string;
  status: "draft" | "publishing" | "published";
  data: string;
  validation: string | null;
  revision: number;
  listing_id: string | null;
  created_at: number;
  updated_at: number;
  published_at: number | null;
}

export interface Draft {
  row: DraftRow;
  data: DraftData;
  images: DraftImageRow[];
  validation?: Validation;
}

const TITLE = { min: 2, max: 60 };
const BODY = { min: 2, max: 4000 };

export function listingUrl(listingId: string): string {
  return `https://www.tutti.ch/de/vi/${encodeURIComponent(listingId)}`;
}

/** The raw value map tutti's /item/validate and /item/save expect (see tutti-api toFormValues). */
export function toFormValues(data: DraftData, images: string[]): ListingFormValues {
  const values: ListingFormValues = {
    listingType: data.category,
    images,
    postalCode: data.postal_code,
    price: data.price,
    subject: data.title,
    body: data.description,
    ricardoCrosspostingEnabled: false,
  };
  if (data.condition !== undefined) values["field:itemCondition"] = data.condition;
  if (data.shipping_available !== undefined)
    values["field:shippingAvailable"] = String(data.shipping_available);
  for (const [k, v] of Object.entries(data.fields ?? {}))
    values[k.startsWith("field:") ? k : `field:${k}`] = v;
  return values;
}

/** Local checks that do not need tutti (lengths, price, postal code). */
export function checkData(data: DraftData): void {
  const bad = (m: string) => new DraftError("invalid_input", m);
  if (!data.category?.trim()) throw bad('category is required (e.g. "toys").');
  const title = data.title?.trim() ?? "";
  if (title.length < TITLE.min || title.length > TITLE.max)
    throw bad(`title must be ${TITLE.min}–${TITLE.max} characters (is ${title.length}).`);
  const body = data.description?.trim() ?? "";
  if (body.length < BODY.min || body.length > BODY.max)
    throw bad(`description must be ${BODY.min}–${BODY.max} characters (is ${body.length}).`);
  if (!Number.isFinite(data.price) || data.price < 0 || data.price > 10_000_000)
    throw bad("price must be a non-negative number in CHF.");
  if (!/^\d{4}$/.test(data.postal_code ?? ""))
    throw bad("postal_code must be a 4-digit Swiss postal code.");
}

/** Hash over everything the published listing will show. Any change invalidates confirm tokens. */
export function contentHash(data: DraftData, images: Pick<DraftImageRow, "sha256">[]): string {
  const canonical = JSON.stringify([
    data.category,
    data.title,
    data.description,
    data.price,
    data.postal_code,
    data.condition ?? null,
    data.shipping_available ?? null,
    Object.entries(data.fields ?? {}).sort(([a], [b]) => a.localeCompare(b)),
    images.map((i) => i.sha256),
  ]);
  return sha256(canonical).slice(0, 32);
}

export class DraftService {
  private readonly key: Buffer;

  constructor(
    private readonly db: Db,
    private readonly config: Config,
    private readonly tutti: TuttiGateway,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    let k = getSetting(db, "confirm_key");
    if (!k) {
      k = randomToken(32);
      setSetting(db, "confirm_key", k);
    }
    this.key = Buffer.from(k, "base64url");
  }

  get maxImages(): number {
    return this.config.maxImages;
  }

  get maxImageBytes(): number {
    return this.config.maxImageBytes;
  }

  get tuttiConfigured(): boolean {
    return this.tutti.configured;
  }

  // ------------------------------------------------------------------ reads

  get(id: string): Draft {
    const row = this.db.prepare("SELECT * FROM drafts WHERE id = ?").get(id) as
      | DraftRow
      | undefined;
    if (!row)
      throw new DraftError(
        "not_found",
        `No draft ${id}.`,
        "Call list_listing_drafts to see drafts.",
      );
    return this.hydrate(row);
  }

  /** Look up a draft by its preview key (the secret in the preview URL). */
  byPreviewKey(key: string): Draft | undefined {
    const row = this.db.prepare("SELECT * FROM drafts WHERE preview_key = ?").get(key) as
      | DraftRow
      | undefined;
    return row && safeEqual(row.preview_key, key) ? this.hydrate(row) : undefined;
  }

  list(status?: DraftRow["status"], limit = 20): Draft[] {
    const rows = (status
      ? this.db
          .prepare("SELECT * FROM drafts WHERE status = ? ORDER BY updated_at DESC LIMIT ?")
          .all(status, limit)
      : this.db
          .prepare("SELECT * FROM drafts ORDER BY updated_at DESC LIMIT ?")
          .all(limit)) as unknown as DraftRow[];
    return rows.map((r) => this.hydrate(r));
  }

  private hydrate(row: DraftRow): Draft {
    const images = this.db
      .prepare("SELECT * FROM draft_images WHERE draft_id = ? ORDER BY position")
      .all(row.id) as unknown as DraftImageRow[];
    return {
      row,
      data: JSON.parse(row.data) as DraftData,
      images,
      validation: row.validation ? (JSON.parse(row.validation) as Validation) : undefined,
    };
  }

  previewUrl(draft: Draft): string {
    return new URL(`/p/${draft.row.preview_key}`, this.config.publicUrl).href;
  }

  imagePath(img: Pick<DraftImageRow, "draft_id" | "id">): string {
    return join(this.config.imageDir, img.draft_id, img.id);
  }

  readImage(img: DraftImageRow): Buffer {
    return readFileSync(this.imagePath(img));
  }

  // ------------------------------------------------------------------ writes

  async create(input: DraftData, images: ImageInput[] = []): Promise<Draft> {
    const data = this.normalize(input);
    checkData(data);
    if (images.length > this.config.maxImages)
      throw new DraftError("invalid_input", `At most ${this.config.maxImages} images per listing.`);
    // Fetch/decode images before writing anything, so a bad image creates no draft.
    const loaded = await Promise.all(images.map((i) => this.loadImage(i)));
    const id = randomId("d");
    const now = Date.now();
    this.db
      .prepare(
        "INSERT INTO drafts (id, preview_key, status, data, revision, created_at, updated_at) VALUES (?, ?, 'draft', ?, 1, ?, ?)",
      )
      .run(id, randomToken(24), JSON.stringify(data), now, now);
    for (const img of loaded) this.storeImage(id, img);
    await this.validate(id);
    log.info("draft.created", { draft: id, images: loaded.length });
    return this.get(id);
  }

  async update(
    id: string,
    patch: Partial<DraftData> & { remove_fields?: string[] },
    images: { add?: ImageInput[]; remove?: number[]; order?: number[] } = {},
  ): Promise<Draft> {
    const draft = this.editable(id);
    const { remove_fields, ...changes } = patch;
    const fields = { ...draft.data.fields, ...changes.fields };
    for (const f of remove_fields ?? []) delete fields[f.replace(/^field:/, "")];
    const data = this.normalize({
      ...draft.data,
      ...Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined)),
      fields,
    } as DraftData);
    checkData(data);

    const removing = new Set(images.remove ?? []);
    for (const p of removing)
      if (!draft.images.some((i) => i.position === p))
        throw new DraftError("invalid_input", `No image at position ${p}.`);
    const remaining = draft.images.length - removing.size + (images.add?.length ?? 0);
    if (remaining > this.config.maxImages)
      throw new DraftError("invalid_input", `At most ${this.config.maxImages} images per listing.`);
    const loaded = await Promise.all((images.add ?? []).map((i) => this.loadImage(i)));

    this.db
      .prepare("UPDATE drafts SET data = ?, revision = revision + 1, updated_at = ? WHERE id = ?")
      .run(JSON.stringify(data), Date.now(), id);
    for (const img of draft.images.filter((i) => removing.has(i.position))) this.deleteImage(img);
    for (const img of loaded) this.storeImage(id, img);
    if (images.order) this.reorder(id, images.order);
    this.renumber(id);
    await this.validate(id);
    return this.get(id);
  }

  /** Add an image from the preview page upload form. */
  addUploadedImage(id: string, bytes: Uint8Array): Draft {
    const draft = this.editable(id);
    if (draft.images.length >= this.config.maxImages)
      throw new DraftError("invalid_input", `At most ${this.config.maxImages} images per listing.`);
    this.storeImage(id, this.checkImage(bytes));
    this.touch(id);
    return this.get(id);
  }

  removeImageAt(id: string, position: number): Draft {
    const draft = this.editable(id);
    const img = draft.images.find((i) => i.position === position);
    if (!img) throw new DraftError("invalid_input", `No image at position ${position}.`);
    this.deleteImage(img);
    this.renumber(id);
    this.touch(id);
    return this.get(id);
  }

  delete(id: string): void {
    const draft = this.get(id);
    if (draft.row.status === "publishing")
      throw new DraftError("invalid_state", "The draft is being published right now.");
    this.db.prepare("DELETE FROM drafts WHERE id = ?").run(id);
    rmSync(join(this.config.imageDir, id), { recursive: true, force: true });
  }

  // ------------------------------------------------------------------ validation

  /** Ask tutti to validate the current draft and store the result (labels too, for the preview). */
  async validate(id: string): Promise<Validation> {
    const draft = this.get(id);
    let validation: Validation;
    if (!this.tutti.configured) {
      validation = {
        checked_at: new Date().toISOString(),
        ok: false,
        skipped: "No tutti account configured; only local checks ran.",
        errors: [],
        labels: draft.validation?.labels ?? {},
        option_labels: draft.validation?.option_labels ?? {},
      };
    } else {
      try {
        // Images are uploaded to tutti only at publish time; validate without them.
        const form = await this.tutti.form(toFormValues(draft.data, []));
        validation = summarize(form, draft.images.length > 0);
      } catch (err) {
        if (!(err instanceof GatewayError)) throw err;
        validation = {
          checked_at: new Date().toISOString(),
          ok: false,
          skipped: err.message,
          errors: [],
          labels: draft.validation?.labels ?? {},
          option_labels: draft.validation?.option_labels ?? {},
        };
      }
    }
    this.db
      .prepare("UPDATE drafts SET validation = ? WHERE id = ?")
      .run(JSON.stringify(validation), id);
    return validation;
  }

  /** The insertion form for a category (or the category list when category is omitted). */
  async form(category?: string, postalCode?: string): Promise<ListingFormField[]> {
    try {
      return await this.tutti.form({
        ...(category ? { listingType: category } : {}),
        ...(postalCode ? { postalCode } : {}),
      });
    } catch (err) {
      throw asDraftError(err);
    }
  }

  /** tutti's category tree (cached by the gateway). */
  async categories(): Promise<Category[]> {
    try {
      return await this.tutti.categories();
    } catch (err) {
      throw asDraftError(err);
    }
  }

  /** Live tutti listings for price research. Skips listings published from this server. */
  async search(query: string, opts: SearchOptions): Promise<SearchHits> {
    try {
      const own = new Set(
        (
          this.db.prepare("SELECT listing_id FROM drafts WHERE listing_id IS NOT NULL").all() as {
            listing_id: string;
          }[]
        ).map((r) => r.listing_id),
      );
      const res = await this.tutti.search(query, { ...opts, limit: opts.limit + own.size });
      const hits = res.hits.filter((h) => !own.has(h.id)).slice(0, opts.limit);
      return { total: res.total, hits };
    } catch (err) {
      throw asDraftError(err);
    }
  }

  // ------------------------------------------------------------------ confirm + publish

  issueConfirmToken(draft: Draft): { token: string; expiresAt: Date } {
    const exp = Date.now() + CONFIRM_TTL_MS;
    const payload = `${draft.row.id}|${contentHash(draft.data, draft.images)}|${exp}`;
    const token = `${Buffer.from(payload).toString("base64url")}.${hmac(this.key, payload).toString("base64url")}`;
    return { token, expiresAt: new Date(exp) };
  }

  verifyConfirmToken(draft: Draft, token: string | undefined): void {
    const hint =
      "Call get_listing_draft to get a fresh confirm_token, show the preview to the user again and wait for their approval.";
    const fail = (m: string) => new DraftError("token_mismatch", m, hint);
    const dot = token?.indexOf(".") ?? -1;
    if (!token || dot <= 0) throw fail("The confirm_token is missing or malformed.");
    const payload = Buffer.from(token.slice(0, dot), "base64url").toString();
    const sig = token.slice(dot + 1);
    if (!safeEqual(sig, hmac(this.key, payload).toString("base64url")))
      throw fail("The confirm_token is not valid.");
    const [draftId, hash, exp] = payload.split("|");
    if (draftId !== draft.row.id) throw fail("The confirm_token belongs to a different draft.");
    if (!exp || Number(exp) < Date.now()) throw fail("The confirm_token has expired.");
    if (!hash || !safeEqual(hash, contentHash(draft.data, draft.images)))
      throw fail("The draft changed after the confirm_token was issued.");
  }

  /**
   * Publish a confirmed draft: re-validate with tutti, upload images, save. Only one
   * publish can run per draft (status 'publishing' is claimed atomically).
   */
  async publish(id: string, confirmToken: string, clientId?: string): Promise<Draft> {
    const draft = this.get(id);
    if (draft.row.status === "published")
      throw new DraftError("invalid_state", "This draft is already published.", undefined, {
        listing_url: draft.row.listing_id ? listingUrl(draft.row.listing_id) : undefined,
      });
    if (draft.row.status === "publishing")
      throw new DraftError("invalid_state", "This draft is being published right now.");
    this.verifyConfirmToken(draft, confirmToken);
    if (!this.tutti.configured)
      throw new DraftError(
        "not_configured",
        "No tutti account is configured.",
        "Set TUTTI_TOKEN on the server and restart it.",
      );

    const claimed = this.db
      .prepare(
        "UPDATE drafts SET status = 'publishing' WHERE id = ? AND status = 'draft' AND revision = ?",
      )
      .run(id, draft.row.revision);
    if (claimed.changes !== 1)
      throw new DraftError(
        "token_mismatch",
        "The draft changed while publishing started.",
        "Call get_listing_draft and confirm again.",
      );

    try {
      const form = await this.tutti.form(toFormValues(draft.data, []));
      const validation = summarize(form, draft.images.length > 0);
      this.db
        .prepare("UPDATE drafts SET validation = ? WHERE id = ?")
        .run(JSON.stringify(validation), id);
      if (!validation.ok)
        throw new DraftError(
          "validation_failed",
          "tutti rejected the draft; nothing was published.",
          "Fix the fields with update_listing_draft, show the new preview and confirm again.",
          { errors: validation.errors },
        );

      const names: string[] = [];
      for (const img of draft.images) {
        if (!img.tutti_filename) {
          const name = await this.tutti.uploadImage(
            this.readImage(img),
            `${img.id}.${extensionFor(img.content_type)}`,
            img.content_type,
          );
          this.db
            .prepare("UPDATE draft_images SET tutti_filename = ? WHERE id = ?")
            .run(name, img.id);
          img.tutti_filename = name;
        }
        names.push(img.tutti_filename);
      }

      const listingId = await this.tutti.save(toFormValues(draft.data, names));
      this.db
        .prepare(
          "UPDATE drafts SET status = 'published', listing_id = ?, published_at = ?, updated_at = ? WHERE id = ?",
        )
        .run(listingId, Date.now(), Date.now(), id);
      audit(this.db, {
        action: "publish",
        draftId: id,
        clientId,
        result: "ok",
        detail: `listing=${listingId} images=${names.length}`,
      });
      log.info("draft.published", { draft: id, listing: listingId, client_id: clientId });
      return this.get(id);
    } catch (err) {
      this.db
        .prepare("UPDATE drafts SET status = 'draft' WHERE id = ? AND status = 'publishing'")
        .run(id);
      const mapped = asDraftError(err);
      audit(this.db, { action: "publish", draftId: id, clientId, result: mapped.code });
      log.warn("draft.publish_failed", { draft: id, code: mapped.code });
      throw mapped;
    }
  }

  // ------------------------------------------------------------------ helpers

  private editable(id: string): Draft {
    const draft = this.get(id);
    if (draft.row.status !== "draft")
      throw new DraftError(
        "invalid_state",
        draft.row.status === "published"
          ? "This draft is already published and can no longer be changed."
          : "This draft is being published right now.",
        draft.row.status === "published" ? "Edit the live listing on tutti.ch instead." : undefined,
      );
    return draft;
  }

  private touch(id: string): void {
    this.db
      .prepare("UPDATE drafts SET revision = revision + 1, updated_at = ? WHERE id = ?")
      .run(Date.now(), id);
  }

  private normalize(d: DraftData): DraftData {
    const fields = Object.fromEntries(
      Object.entries(d.fields ?? {})
        .map(([k, v]) => [k.replace(/^field:/, ""), String(v)] as const)
        .filter(([k]) => k !== "itemCondition" && k !== "shippingAvailable"),
    );
    // Accept the two common fields also via `fields`.
    const condition = d.condition ?? d.fields?.itemCondition ?? d.fields?.["field:itemCondition"];
    const rawShipping = d.fields?.shippingAvailable ?? d.fields?.["field:shippingAvailable"];
    const shipping =
      d.shipping_available ??
      (rawShipping === undefined ? undefined : String(rawShipping) === "true");
    return {
      category: String(d.category ?? "").trim(),
      title: String(d.title ?? "").trim(),
      description: String(d.description ?? "").trim(),
      price: Math.round(Number(d.price) * 100) / 100,
      postal_code: String(d.postal_code ?? this.config.defaultPostalCode ?? "").trim(),
      ...(condition !== undefined ? { condition: String(condition) } : {}),
      ...(shipping !== undefined ? { shipping_available: Boolean(shipping) } : {}),
      ...(Object.keys(fields).length ? { fields } : {}),
    };
  }

  private checkImage(bytes: Uint8Array): { bytes: Uint8Array; type: string } {
    if (bytes.length === 0) throw new DraftError("invalid_input", "The image is empty.");
    if (bytes.length > this.config.maxImageBytes)
      throw new DraftError(
        "invalid_input",
        `The image is larger than ${Math.round(this.config.maxImageBytes / 1024 / 1024)} MB.`,
      );
    const type = sniffImageType(bytes);
    if (!type)
      throw new DraftError("invalid_input", "Only JPEG, PNG and WebP images are supported.");
    return { bytes, type };
  }

  private async loadImage(input: ImageInput): Promise<{ bytes: Uint8Array; type: string }> {
    try {
      const bytes =
        "url" in input
          ? await fetchImage(input.url, this.config.maxImageBytes, this.fetchImpl)
          : decodeBase64Image(input.data);
      return this.checkImage(bytes);
    } catch (err) {
      if (err instanceof ImageError) throw new DraftError("invalid_input", err.message);
      throw err;
    }
  }

  private storeImage(draftId: string, img: { bytes: Uint8Array; type: string }): void {
    const id = randomId("i");
    const dir = join(this.config.imageDir, draftId);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, id), img.bytes);
    const next = (
      this.db
        .prepare("SELECT COALESCE(MAX(position), 0) + 1 AS n FROM draft_images WHERE draft_id = ?")
        .get(draftId) as { n: number }
    ).n;
    this.db
      .prepare(
        "INSERT INTO draft_images (id, draft_id, position, content_type, sha256, size, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .run(id, draftId, next, img.type, sha256(img.bytes), img.bytes.length, Date.now());
  }

  private deleteImage(img: DraftImageRow): void {
    this.db.prepare("DELETE FROM draft_images WHERE id = ?").run(img.id);
    rmSync(this.imagePath(img), { force: true });
  }

  /** Move the images at the given positions to the front, in that order. */
  private reorder(draftId: string, order: number[]): void {
    const images = this.hydrate(this.get(draftId).row).images;
    const first = order
      .map((p) => images.find((i) => i.position === p))
      .filter((i): i is DraftImageRow => Boolean(i));
    const rest = images.filter((i) => !first.includes(i));
    const set = this.db.prepare("UPDATE draft_images SET position = ? WHERE id = ?");
    [...first, ...rest].forEach((img, i) => {
      set.run(1000 + i, img.id);
    });
  }

  /** Renumber positions 1..n keeping their order. */
  private renumber(draftId: string): void {
    const ids = (
      this.db
        .prepare("SELECT id FROM draft_images WHERE draft_id = ? ORDER BY position")
        .all(draftId) as { id: string }[]
    ).map((r) => r.id);
    const set = this.db.prepare("UPDATE draft_images SET position = ? WHERE id = ?");
    ids.forEach((id, i) => {
      set.run(i + 1, id);
    });
  }
}

/** Turn tutti's form into a validation summary. */
export function summarize(form: ListingFormField[], hasLocalImages: boolean): Validation {
  const labels: Record<string, string> = {};
  const optionLabels: Record<string, Record<string, string>> = {};
  for (const f of form) {
    labels[f.name] = f.label;
    if (f.options?.length)
      optionLabels[f.name] = Object.fromEntries(f.options.map((o) => [o.value, o.label]));
  }
  const errors = form
    .filter((f) => f.error && !(f.name === "images" && hasLocalImages))
    .map((f) => ({ field: f.name, label: f.label, message: f.error?.message ?? "invalid" }));
  const missing = form
    .filter((f) => f.error && f.mandatory && f.name.startsWith("field:"))
    .map((f) => ({
      field: f.name.replace(/^field:/, ""),
      label: f.label,
      ...(f.options?.length ? { options: f.options.map((o) => o.value) } : {}),
    }));
  return {
    checked_at: new Date().toISOString(),
    ok: errors.length === 0,
    errors,
    ...(missing.length ? { missing_fields: missing } : {}),
    labels,
    option_labels: optionLabels,
  };
}

export function asDraftError(err: unknown): DraftError {
  if (err instanceof DraftError) return err;
  if (err instanceof GatewayError) {
    const hint =
      err.code === "unauthorized" || err.code === "not_configured"
        ? "Ask the server owner to set a fresh TUTTI_TOKEN."
        : err.code === "backend_unavailable"
          ? "Try again in a minute."
          : undefined;
    return new DraftError(
      err.code,
      err.message,
      hint,
      err.fields
        ? { errors: err.fields.map((f) => ({ field: f.name, label: f.label, message: f.message })) }
        : undefined,
    );
  }
  log.error("unexpected", { error: err instanceof Error ? err.message : String(err) });
  return new DraftError("backend_unavailable", "Unexpected server error.");
}
