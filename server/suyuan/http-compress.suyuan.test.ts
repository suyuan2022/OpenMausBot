// suyuan fork: the main port's br/gzip, over real sockets so headers and bodies are what a browser would get.
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, request, type IncomingHttpHeaders, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import { gzipTunnelReplies, json } from "../harness/http.ts";
import { serveStatic } from "../static-files.ts";
import { compressMainReplies, pickCoding, resetStaticCache, staticCacheStats } from "./http-compress.ts";

const dir = mkdtempSync(join(tmpdir(), "omb-compress-"));
const PAGE = `<!doctype html><title>app</title>${"<p>page one</p>".repeat(200)}`;
const SCRIPT = `export const words = ${JSON.stringify("streamed reply ".repeat(4000))};`;
const PICTURE = randomBytes(8192);
const BIG = { rows: Array.from({ length: 400 }, (_, id) => ({ id, name: `conversation ${id}`, text: "the same words again and again" })) };
writeFileSync(join(dir, "index.html"), PAGE);
mkdirSync(join(dir, "assets"));
writeFileSync(join(dir, "assets", "app-1a2b.js"), SCRIPT);
writeFileSync(join(dir, "assets", "tiny-3c4d.js"), "export {};");
writeFileSync(join(dir, "assets", "logo-5e6f.png"), PICTURE);

const servers: Server[] = [];
async function listen(handle: (req: IncomingMessage, res: ServerResponse) => unknown): Promise<number> {
  const server = createServer(handle);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

/** A raw request: nothing here decodes the body or adds an Accept-Encoding of its own. */
function get(port: number, path: string, accept?: string, method = "GET"): Promise<{ status: number; headers: IncomingHttpHeaders; raw: Buffer; text: string }> {
  return new Promise((resolve, reject) => {
    const req = request({ port, host: "127.0.0.1", path, method, headers: accept === undefined ? {} : { "accept-encoding": accept } }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        const raw = Buffer.concat(chunks);
        const coding = res.headers["content-encoding"];
        const text = (coding === "br" ? brotliDecompressSync(raw) : coding === "gzip" ? gunzipSync(raw) : raw).toString("utf8");
        resolve({ status: res.statusCode ?? 0, headers: res.headers, raw, text });
      });
    });
    req.on("error", reject);
    req.end();
  });
}

const routes = (req: IncomingMessage, res: ServerResponse) => {
  const path = (req.url ?? "/").split("?")[0]!;
  if (path === "/api/big") return json(res, 200, BIG);
  if (path === "/api/small") return json(res, 200, { ok: true });
  if (path === "/api/none") return json(res, 204, BIG);
  if (path === "/api/encoded") { res.setHeader("content-encoding", "identity"); return json(res, 200, BIG); }
  if (path === "/api/cookie") { res.setHeader("vary", "Cookie"); return json(res, 200, BIG); }
  if (path === "/api/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
    res.write(`data: ${JSON.stringify(BIG)}\n\n`);
    return res.end();
  }
  if (path === "/api/download") {
    res.writeHead(200, { "content-type": "application/octet-stream" });
    return res.end(Buffer.from(JSON.stringify(BIG)));
  }
  if (!serveStatic(res, path, dir)) res.writeHead(404).end();
};

let main: number;
let plain: number;
let tunnel: number;
beforeAll(async () => {
  main = await listen(compressMainReplies(routes));
  plain = await listen(routes);
  tunnel = await listen(gzipTunnelReplies(routes));
});
afterEach(() => resetStaticCache());
afterAll(async () => {
  await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
  rmSync(dir, { recursive: true, force: true });
});

describe("pickCoding", () => {
  it("takes br when the client does, then gzip, else nothing", () => {
    expect(pickCoding("gzip, deflate, br")).toBe("br");
    expect(pickCoding("gzip, deflate, br, zstd")).toBe("br");
    expect(pickCoding("gzip, deflate")).toBe("gzip");
    expect(pickCoding("x-gzip")).toBe("gzip");
    expect(pickCoding(["gzip", "br"])).toBe("br");
    expect(pickCoding("*")).toBe("br");
    expect(pickCoding("deflate")).toBeNull();
    expect(pickCoding("identity")).toBeNull();
    expect(pickCoding("")).toBeNull();
    expect(pickCoding(undefined)).toBeNull();
  });

  it("honours q=0, q-weight priority and lets a named coding outrank the wildcard", () => {
    expect(pickCoding("br;q=0, gzip")).toBe("gzip");
    expect(pickCoding("br;q=0, gzip;q=0")).toBeNull();
    expect(pickCoding("*;q=0, gzip;q=0.5")).toBe("gzip");
    expect(pickCoding("br;q=0, *")).toBe("gzip");
    expect(pickCoding("gzip;q=nonsense")).toBeNull();
    expect(pickCoding("gzip;q=1, br;q=0.1")).toBe("gzip");
    expect(pickCoding("identity;q=1, gzip;q=0.2")).toBeNull();
    expect(pickCoding("identity;q=0.5, gzip;q=0.8")).toBe("gzip");
  });
});

describe("the bundle's files", () => {
  it("packs a hashed script with br, else gzip, else as it is, each with its exact length", async () => {
    const br = await get(main, "/assets/app-1a2b.js", "gzip, deflate, br");
    expect(br.headers["content-encoding"]).toBe("br");
    expect(br.text).toBe(SCRIPT);
    expect(Number(br.headers["content-length"])).toBe(br.raw.length);
    expect(br.raw.length).toBeLessThan(Buffer.byteLength(SCRIPT) / 4);
    expect(br.headers).toMatchObject({ "content-type": "text/javascript", "cache-control": "public, max-age=31536000, immutable", vary: "Accept-Encoding" });

    const gz = await get(main, "/assets/app-1a2b.js", "gzip");
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(gz.text).toBe(SCRIPT);
    expect(Number(gz.headers["content-length"])).toBe(gz.raw.length);

    const none = await get(main, "/assets/app-1a2b.js");
    expect(none.headers["content-encoding"]).toBeUndefined();
    expect(none.text).toBe(SCRIPT);
    expect(Number(none.headers["content-length"])).toBe(Buffer.byteLength(SCRIPT));
    expect(none.headers.vary, "a cache between must not hand this copy to a client that asked for br").toBe("Accept-Encoding");
  });

  it("answers the same on a listener nothing wraps: the files are packed wherever they are served", async () => {
    expect((await get(plain, "/assets/app-1a2b.js", "br")).headers["content-encoding"]).toBe("br");
  });

  it("leaves a picture and a file too small to gain alone, and says nothing of Accept-Encoding for them", async () => {
    const picture = await get(main, "/assets/logo-5e6f.png", "gzip, br");
    expect(picture.headers["content-encoding"]).toBeUndefined();
    expect(picture.headers.vary).toBeUndefined();
    expect(picture.raw.equals(PICTURE)).toBe(true);
    expect(Number(picture.headers["content-length"])).toBe(PICTURE.length);

    const tiny = await get(main, "/assets/tiny-3c4d.js", "gzip, br");
    expect(tiny.headers["content-encoding"]).toBeUndefined();
    expect(tiny.headers.vary).toBeUndefined();
    expect(tiny.text).toBe("export {};");
  });

  it("packs the page, never cached by the browser, and serves a release's new page at once", async () => {
    const before = await get(main, "/", "br");
    expect(before.headers).toMatchObject({ "content-encoding": "br", "content-type": "text/html", "cache-control": "no-cache", "x-frame-options": "DENY", vary: "Accept-Encoding" });
    expect(before.text).toBe(PAGE);
    const next = PAGE.replace(/page one/g, "page two");
    writeFileSync(join(dir, "index.html"), next);
    utimesSync(join(dir, "index.html"), new Date(), new Date(Date.now() + 5_000));
    try {
      expect((await get(main, "/", "br")).text).toBe(next);
      expect((await get(main, "/settings", "gzip")).text, "the app's own paths answer with the page").toBe(next);
      expect((await get(main, "/")).text).toBe(next);
    } finally {
      writeFileSync(join(dir, "index.html"), PAGE);
    }
  });

  it("answers a missing chunk with the page, packed but never immutable", async () => {
    const missing = await get(main, "/assets/gone-0000.js", "br");
    expect(missing.headers).toMatchObject({ "content-type": "text/html", "cache-control": "no-cache", "content-encoding": "br" });
    expect(missing.text).toBe(PAGE);
  });

  it("keeps a hashed file in memory without another look at the disk, packed once for many requests", async () => {
    const first = await Promise.all(Array.from({ length: 8 }, () => get(main, "/assets/app-1a2b.js", "br")));
    for (const one of first) expect(one.text).toBe(SCRIPT);
    expect(staticCacheStats()).toEqual({ files: 1, bytes: Buffer.byteLength(SCRIPT) + first[0]!.raw.length });
    const moved = join(dir, "assets", "app-1a2b.js");
    rmSync(moved);
    try {
      const again = await get(main, "/assets/app-1a2b.js", "br");
      expect(again.headers["content-encoding"]).toBe("br");
      expect(again.text).toBe(SCRIPT);
    } finally {
      writeFileSync(moved, SCRIPT);
    }
  });

  it("holds a bounded number of files whatever is asked for", async () => {
    for (let n = 0; n < 300; n++) writeFileSync(join(dir, "assets", `chunk-${n}.js`), `export const n = ${n};`);
    for (let n = 0; n < 300; n++) expect((await get(main, `/assets/chunk-${n}.js`)).text).toBe(`export const n = ${n};`);
    expect(staticCacheStats().files).toBe(256);
    expect((await get(main, "/assets/chunk-0.js")).text, "one dropped from memory is read again").toBe("export const n = 0;");
  });
});

describe("the main port's JSON replies", () => {
  it("packs a large reply with br, else gzip, and tells caches the reply varies", async () => {
    const br = await get(main, "/api/big", "gzip, deflate, br");
    expect(br.headers).toMatchObject({ "content-encoding": "br", "content-type": "application/json", vary: "Accept-Encoding" });
    expect(JSON.parse(br.text)).toEqual(BIG);
    expect(br.raw.length).toBeLessThan(Buffer.byteLength(JSON.stringify(BIG)) / 4);

    const gz = await get(main, "/api/big", "gzip");
    expect(gz.headers["content-encoding"]).toBe("gzip");
    expect(JSON.parse(gz.text)).toEqual(BIG);

    const none = await get(main, "/api/big");
    expect(none.headers["content-encoding"]).toBeUndefined();
    expect(none.headers.vary).toBe("Accept-Encoding");
    expect(Number(none.headers["content-length"])).toBe(Buffer.byteLength(JSON.stringify(BIG)));
    expect(JSON.parse(none.text)).toEqual(BIG);

    expect((await get(main, "/api/cookie", "br")).headers.vary, "a route's own Vary is kept").toBe("Cookie, Accept-Encoding");
  });

  it("leaves alone a small reply, one with no body, one already encoded, and a HEAD", async () => {
    const small = await get(main, "/api/small", "gzip, br");
    expect(small.headers["content-encoding"]).toBeUndefined();
    expect(small.headers.vary).toBeUndefined();
    expect(small.text).toBe('{"ok":true}');

    expect((await get(main, "/api/none", "gzip, br")).headers["content-encoding"]).toBeUndefined();
    const encoded = await get(main, "/api/encoded", "gzip, br");
    expect(encoded.headers["content-encoding"]).toBe("identity");
    expect(JSON.parse(encoded.raw.toString("utf8"))).toEqual(BIG);
    const head = await get(main, "/api/big", "gzip, br", "HEAD");
    expect(head.headers["content-encoding"]).toBeUndefined();
    expect(head.raw.length).toBe(0);
  });

  it("never touches a stream or a download, whatever the client accepts", async () => {
    const events = await get(main, "/api/events", "gzip, br");
    expect(events.headers["content-encoding"]).toBeUndefined();
    expect(events.headers["content-type"]).toBe("text/event-stream");
    expect(events.raw.toString("utf8")).toBe(`data: ${JSON.stringify(BIG)}\n\n`);
    const download = await get(main, "/api/download", "gzip, br");
    expect(download.headers["content-encoding"]).toBeUndefined();
    expect(JSON.parse(download.raw.toString("utf8"))).toEqual(BIG);
  });

  it("packs only on the listener it wraps, and leaves the phone tunnel's gzip as upstream has it", async () => {
    const other = await get(plain, "/api/big", "gzip, br");
    expect(other.headers["content-encoding"]).toBeUndefined();
    expect(other.headers.vary).toBeUndefined();
    expect(JSON.parse(other.text)).toEqual(BIG);
    expect((await get(tunnel, "/api/big", "gzip, br")).headers["content-encoding"]).toBe("gzip");
  });
});
