import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import {
  type ListingFormField,
  type ListingFormValues,
  Session,
  type SessionSnapshot,
  TuttiClient,
  TuttiHttpError,
  TuttiListingValidationError,
  TuttiNetworkError,
} from "tutti-api";
import type { Config } from "../config.js";
import { type Db, getSetting, setSetting } from "../db.js";

export type { ListingFormField, ListingFormValues };

/** What the MCP server needs from tutti. Faked in tests. */
export interface TuttiGateway {
  readonly configured: boolean;
  /** /item/validate: the insertion form for these values (fields with `error` are invalid). */
  form(values: ListingFormValues): Promise<ListingFormField[]>;
  /** /item/imageUpload: returns tutti's filename for the image. */
  uploadImage(data: Uint8Array, filename: string, contentType: string): Promise<string>;
  /** /item/save without client-side validation (the caller validated). Returns the listing id. */
  save(values: ListingFormValues): Promise<string>;
  /** Cheap authenticated call for /readyz. */
  ping(): Promise<void>;
}

/** Errors surfaced to tools. `code` is one of a fixed set; backend bodies never leak. */
export class GatewayError extends Error {
  constructor(
    readonly code: "not_configured" | "unauthorized" | "rejected" | "backend_unavailable",
    message: string,
    readonly fields?: { name: string; label: string; message: string }[],
  ) {
    super(message);
  }
}

function mapError(err: unknown): never {
  if (err instanceof GatewayError) throw err;
  if (err instanceof TuttiListingValidationError)
    throw new GatewayError("rejected", "tutti rejected the listing.", err.fields);
  if (err instanceof TuttiHttpError) {
    if (err.status === 401 || err.status === 403)
      throw new GatewayError(
        "unauthorized",
        "tutti refused the session token. It may have expired: set a fresh TUTTI_TOKEN.",
      );
    if (err.status >= 400 && err.status < 500)
      throw new GatewayError("rejected", `tutti rejected the request (HTTP ${err.status}).`);
    throw new GatewayError("backend_unavailable", `tutti returned HTTP ${err.status}.`);
  }
  if (err instanceof TuttiNetworkError)
    throw new GatewayError("backend_unavailable", "tutti could not be reached.");
  throw new GatewayError("backend_unavailable", "Unexpected error talking to tutti.");
}

/** Builds the tutti session from TUTTI_TOKEN or a session JSON file (from tutti-api's demo:session). */
export function buildSession(config: Config, db: Db): Session | undefined {
  let snapshot: SessionSnapshot | undefined;
  if (existsSync(config.tuttiSessionFile)) {
    snapshot = JSON.parse(readFileSync(config.tuttiSessionFile, "utf8")) as SessionSnapshot;
  }
  const token = config.tuttiToken ?? snapshot?.auth?.token;
  if (!token) return undefined;
  // Keep one stable device hash per installation.
  let hash = snapshot?.tuttiHash ?? getSetting(db, "tutti_hash");
  if (!hash) {
    hash = randomUUID();
    setSetting(db, "tutti_hash", hash);
  }
  return new Session({
    tuttiHash: hash,
    app: snapshot?.app,
    language: snapshot?.language ?? "de",
    auth: { ...snapshot?.auth, token },
  });
}

export class TuttiApiGateway implements TuttiGateway {
  private readonly client?: TuttiClient;

  constructor(session: Session | undefined, baseURL?: string) {
    if (session) this.client = new TuttiClient({ session, baseURL });
  }

  get configured(): boolean {
    return this.client !== undefined;
  }

  private need(): TuttiClient {
    if (!this.client)
      throw new GatewayError(
        "not_configured",
        "No tutti account is configured. Set TUTTI_TOKEN (or mount a tutti-session.json) and restart.",
      );
    return this.client;
  }

  async form(values: ListingFormValues): Promise<ListingFormField[]> {
    try {
      return (await this.need().listings.form(values)).form ?? [];
    } catch (err) {
      mapError(err);
    }
  }

  async uploadImage(data: Uint8Array, filename: string, contentType: string): Promise<string> {
    try {
      return await this.need().listings.uploadImage(data, filename, contentType);
    } catch (err) {
      mapError(err);
    }
  }

  async save(values: ListingFormValues): Promise<string> {
    try {
      return await this.need().listings.create(values, { validate: false });
    } catch (err) {
      mapError(err);
    }
  }

  async ping(): Promise<void> {
    try {
      await this.need().account.profile();
    } catch (err) {
      mapError(err);
    }
  }
}
