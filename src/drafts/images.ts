import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

export class ImageError extends Error {}

export const IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;

/** Detect the image type from magic bytes; returns undefined for anything else. */
export function sniffImageType(data: Uint8Array): (typeof IMAGE_TYPES)[number] | undefined {
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff)
    return "image/jpeg";
  if (
    data.length >= 8 &&
    [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a].every((b, i) => data[i] === b)
  )
    return "image/png";
  if (
    data.length >= 12 &&
    Buffer.from(data.subarray(0, 4)).toString("latin1") === "RIFF" &&
    Buffer.from(data.subarray(8, 12)).toString("latin1") === "WEBP"
  )
    return "image/webp";
  return undefined;
}

export function extensionFor(type: string): string {
  return type === "image/png" ? "png" : type === "image/webp" ? "webp" : "jpeg";
}

/** Decode base64 (optionally a data: URL) into bytes. */
export function decodeBase64Image(input: string): Uint8Array {
  const m = /^data:[^;,]+;base64,(.*)$/s.exec(input.trim());
  const b64 = (m ? (m[1] ?? "") : input).replace(/\s+/g, "");
  if (!/^[A-Za-z0-9+/_-]*={0,2}$/.test(b64))
    throw new ImageError("Image data is not valid base64.");
  return new Uint8Array(Buffer.from(b64, "base64"));
}

function privateAddress(ip: string): boolean {
  if (isIP(ip) === 6) {
    const v = ip.toLowerCase();
    if (v.startsWith("::ffff:")) return privateAddress(v.slice(7));
    return (
      v === "::1" ||
      v === "::" ||
      v.startsWith("fc") ||
      v.startsWith("fd") ||
      v.startsWith("fe8") ||
      v.startsWith("fe9") ||
      v.startsWith("fea") ||
      v.startsWith("feb")
    );
  }
  const [a = 0, b = 0] = ip.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a >= 224
  );
}

async function assertPublicHost(url: URL): Promise<void> {
  if (url.protocol !== "https:") throw new ImageError("Image URLs must use https.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (addresses.length === 0 || addresses.some((a) => privateAddress(a.address)))
    throw new ImageError("Image URLs must point to a public host.");
}

/** Download from a public HTTPS host, following at most 3 redirects. */
export async function fetchPublic(
  rawUrl: string,
  maxBytes: number,
  fetchImpl: typeof fetch = fetch,
): Promise<Uint8Array> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ImageError("Not a valid URL.");
  }
  for (let hop = 0; hop <= 3; hop++) {
    await assertPublicHost(url);
    let res: Response;
    try {
      res = await fetchImpl(url, { redirect: "manual", signal: AbortSignal.timeout(15_000) });
    } catch {
      throw new ImageError(`Could not download ${url.host}.`);
    }
    if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
      url = new URL(res.headers.get("location") as string, url);
      continue;
    }
    if (!res.ok || !res.body) throw new ImageError(`Download failed with HTTP ${res.status}.`);
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > maxBytes) throw new ImageError("Image is too large.");
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      total += chunk.length;
      if (total > maxBytes) throw new ImageError("Image is too large.");
      chunks.push(chunk);
    }
    return new Uint8Array(Buffer.concat(chunks));
  }
  throw new ImageError("Too many redirects.");
}

export const fetchImage = fetchPublic;
