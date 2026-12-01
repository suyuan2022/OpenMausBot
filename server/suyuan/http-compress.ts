// suyuan fork: br/gzip on the main port, which upstream leaves uncompressed (its own routes sit behind Caddy's `encode`
// or the phone tunnel's gzip). This deployment reaches the main port through a 3 Mbps relay that passes bytes as they
// are, so the bundle and the JSON API are compressed here: static files from a bounded in-memory cache, whole JSON
// replies sent by `json()`. Streams (SSE, downloads) and WebSocket upgrades never pass through either.
import { readFileSync, statSync } from "node:fs";
import type { IncomingMessage, OutgoingHttpHeaders, ServerResponse } from "node:http";
import { extname } from "node:path";
import { brotliCompress, constants, gzip } from "node:zlib";

import { varyOnEncoding } from "../harness/tunnel-gzip.ts";

export type Coding = "br" | "gzip";

/** Below this, the framing and a zlib pass cost more than they save. */
export const COMPRESS_MIN_BYTES = 1024;
/** Measured on this bundle's first screen (4.9 MB): 6 packs to 1.24 MB in 65 ms; 11 saves 130 KB more for 4.6 s. */
const STATIC_BROTLI_QUALITY = 6;
/** A JSON reply is packed once per request, so it takes the faster setting. */
const JSON_BROTLI_QUALITY = 4;
const CACHE_MAX_BYTES = 64 * 1024 * 1024;
const CACHE_MAX_FILES = 256;
const COMPRESSIBLE = new Set([".html", ".js", ".css", ".svg", ".json", ".webmanifest", ".txt"]);
const JSON_TYPE = /^application\/json\s*(;|$)/i;

/** The coding to answer `Accept-Encoding` with: highest q-weight among br, gzip and identity, preferring br > gzip >
 * identity on ties. A named coding outranks `*`, and q=0 refuses. */
export function pickCoding(header: string | string[] | undefined): Coding | null {
  const weights = new Map<string, number>();
  for (const entry of [header ?? ""].flat().join(",").split(",")) {
    const [coding, ...params] = entry.split(";").map((part) => part.trim().toLowerCase());
    if (!coding) continue;
    const q = params.find((param) => param.startsWith("q="));
    const parsed = q === undefined ? 1 : Number(q.slice(2));
    if (Number.isNaN(parsed)) continue;
    weights.set(coding === "x-gzip" ? "gzip" : coding, parsed);
  }
  const star = weights.get("*");
  const br = weights.get("br") ?? star ?? 0;
  const gzip = weights.get("gzip") ?? star ?? 0;
  const identity = weights.get("identity") ?? (star === 0 ? 0 : 1);
  if (br <= 0 && gzip <= 0) return null;
  const best: Coding = br >= gzip ? "br" : "gzip";
  const bestWeight = best === "br" ? br : gzip;
  return bestWeight >= identity ? best : null;
}

function pack(coding: Coding, raw: Buffer, quality: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const done = (error: Error | null, packed: Buffer) => (error ? reject(error) : resolve(packed));
    if (coding === "gzip") gzip(raw, done);
    else brotliCompress(raw, { params: { [constants.BROTLI_PARAM_QUALITY]: quality, [constants.BROTLI_PARAM_SIZE_HINT]: raw.length } }, done);
  });
}

interface CachedFile {
  raw: Buffer;
  mtimeMs: number;
  size: number;
  /** Each coding's packed body: a promise while zlib works, so two requests for one file pack it once. */
  packed: Partial<Record<Coding, Buffer | Promise<Buffer>>>;
  bytes: number;
}

const files = new Map<string, CachedFile>();
let cachedBytes = 0;

function forget(file: string): void {
  const entry = files.get(file);
  if (!entry) return;
  files.delete(file);
  cachedBytes -= entry.bytes;
}

function trim(): void {
  while (files.size > CACHE_MAX_FILES || (cachedBytes > CACHE_MAX_BYTES && files.size > 0)) forget(files.keys().next().value!);
}

/** The file's bytes, from memory when it holds them. A hashed `/assets/` file never changes, so it is kept without a
 * look at the disk; any other file (index.html) is kept only while its mtime and size stay what they were, so a
 * release's new page is served at once. Throws when the file cannot be read. */
function load(file: string, immutable: boolean): CachedFile {
  let entry = files.get(file);
  if (!entry || !immutable) {
    const stat = statSync(file);
    if (!entry || entry.mtimeMs !== stat.mtimeMs || entry.size !== stat.size) {
      const raw = readFileSync(file);
      forget(file);
      entry = { raw, mtimeMs: stat.mtimeMs, size: stat.size, packed: {}, bytes: raw.length };
      cachedBytes += entry.bytes;
    }
  }
  files.delete(file);
  files.set(file, entry);
  trim();
  return entry;
}

function packedBody(file: string, entry: CachedFile, coding: Coding): Buffer | Promise<Buffer> {
  const held = entry.packed[coding];
  if (held) return held;
  const packing = pack(coding, entry.raw, STATIC_BROTLI_QUALITY).then((packed) => {
    // A body that packs no smaller is sent as it is.
    const body = packed.length < entry.raw.length ? packed : entry.raw;
    entry.packed[coding] = body;
    if (files.get(file) === entry && body !== entry.raw) {
      entry.bytes += body.length;
      cachedBytes += body.length;
      trim();
    }
    return body;
  });
  entry.packed[coding] = packing;
  packing.catch(() => { delete entry.packed[coding]; });
  return packing;
}

/** Answers 200 with the file at `file`, packed for the request's Accept-Encoding when its type compresses, always with
 * its exact Content-Length. Throws before anything is sent when the file cannot be read, so the caller can fall back. */
export function sendStaticFile(res: ServerResponse, file: string, headers: OutgoingHttpHeaders, immutable: boolean): void {
  const entry = load(file, immutable);
  const negotiated = COMPRESSIBLE.has(extname(file).toLowerCase()) && entry.raw.length >= COMPRESS_MIN_BYTES;
  const send = (body: Buffer) => {
    const coding = body === entry.raw ? undefined : wanted;
    res.writeHead(200, { ...headers, ...(negotiated ? { vary: varyOnEncoding(headers.vary) } : {}), ...(coding ? { "content-encoding": coding } : {}), "content-length": body.length });
    res.end(body);
  };
  // A test's bare response has no request.
  const wanted = negotiated ? pickCoding((res as { req?: IncomingMessage }).req?.headers["accept-encoding"]) : null;
  if (!wanted) return send(entry.raw);
  const body = packedBody(file, entry, wanted);
  if (Buffer.isBuffer(body)) return send(body);
  const whenPacked = (packed: Buffer) => { if (!res.headersSent && !res.destroyed) send(packed); };
  void body.then(whenPacked, () => whenPacked(entry.raw));
}

const mainReplies = new WeakSet<ServerResponse>();

/** Wraps the main port's request handler: only its replies are packed by `sendMainJson`. WebSocket upgrades are a
 * separate server event and never pass here. */
export function compressMainReplies<T>(handle: (req: IncomingMessage, res: ServerResponse) => T) {
  return (req: IncomingMessage, res: ServerResponse): T => {
    mainReplies.add(res);
    return handle(req, res);
  };
}

/** Sends a whole JSON `body` on the main port, packed when the client takes br or gzip. False means it is not a
 * candidate (another listener, a small or bodiless reply, one already encoded) and nothing was sent: the caller
 * replies exactly as it did before. */
export function sendMainJson(res: ServerResponse, status: number, headers: OutgoingHttpHeaders, body: string): boolean {
  if (!mainReplies.has(res) || res.req.method === "HEAD" || status === 204 || status === 304) return false;
  if (!JSON_TYPE.test(String(headers["content-type"] ?? "")) || headers["content-encoding"] || res.hasHeader("content-encoding")) return false;
  // JSON.stringify(undefined) is undefined, whatever its type says.
  if (typeof body !== "string") return false;
  const raw = Buffer.from(body);
  if (raw.length < COMPRESS_MIN_BYTES) return false;
  const vary = varyOnEncoding(headers.vary ?? res.getHeader("vary"));
  const coding = pickCoding(res.req.headers["accept-encoding"]);
  if (!coding) {
    res.writeHead(status, { ...headers, vary, "content-length": raw.length }).end(raw);
    return true;
  }
  // Headers now, so the reply counts as answered at once; the body once zlib, off the event loop, is done.
  res.writeHead(status, { ...headers, vary, "content-encoding": coding });
  void pack(coding, raw, JSON_BROTLI_QUALITY).then((packed) => { if (!res.writableEnded) res.end(packed); }, () => res.destroy());
  return true;
}

/** Tests only. */
export function resetStaticCache(): void {
  files.clear();
  cachedBytes = 0;
}

/** Tests only. */
export function staticCacheStats(): { files: number; bytes: number } {
  return { files: files.size, bytes: cachedBytes };
}
