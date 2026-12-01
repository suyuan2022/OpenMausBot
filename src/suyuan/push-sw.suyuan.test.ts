// suyuan fork: the push worker keeps the bundle's hashed files on the device and stands in front of nothing else.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SOURCE = readFileSync(join(ROOT, "public", "suyuan-push-sw.js"), "utf8");
const ORIGIN = "https://bot.example";

class FakeCache {
  entries = new Map<string, Response>();
  async match(request: Request) { return this.entries.get(request.url)?.clone(); }
  async put(request: Request, response: Response) { this.entries.set(request.url, response); }
  async keys() { return [...this.entries.keys()].map((url) => new Request(url)); }
  async delete(request: Request) { return this.entries.delete(request.url); }
}

/** A response as a same-origin fetch gives it to a worker. */
function sameOrigin(body: string, init: ResponseInit & { type?: string } = {}): Response {
  const response = new Response(body, { status: 200, headers: { "content-type": "text/javascript" }, ...init });
  Object.defineProperty(response, "type", { value: init.type ?? "basic" });
  return response;
}

type Listener = (event: Record<string, unknown>) => void;

function boot(options: { storage?: "none"; network?: (request: Request) => Promise<Response> } = {}) {
  const listeners: Record<string, Listener> = {};
  const stores = new Map<string, FakeCache>();
  const network = vi.fn(options.network ?? (async (request: Request) => sameOrigin(`body of ${new URL(request.url).pathname}`)));
  const caches = {
    open: vi.fn(async (name: string) => {
      if (options.storage === "none") throw new Error("no cache storage");
      if (!stores.has(name)) stores.set(name, new FakeCache());
      return stores.get(name)!;
    }),
    keys: async () => [...stores.keys()],
    delete: async (name: string) => stores.delete(name),
  };
  const worker = {
    addEventListener: (type: string, listener: Listener) => { listeners[type] = listener; },
    skipWaiting: vi.fn(),
    location: { origin: ORIGIN },
    clients: { claim: vi.fn(async () => {}), matchAll: vi.fn(async (): Promise<unknown[]> => []), openWindow: vi.fn(async () => {}) },
    registration: { showNotification: vi.fn(async () => {}) },
  };
  // The worker is a plain script with no exports, run as a browser runs it: against its own globals.
  new Function("self", "caches", "fetch", SOURCE)(worker, caches, network);

  /** Dispatches `type` and resolves once everything the worker asked to wait for is done. */
  async function dispatch(type: string, event: Record<string, unknown> = {}) {
    const waits: Promise<unknown>[] = [];
    let answer: Promise<Response> | undefined;
    listeners[type]!({ ...event, waitUntil: (work: Promise<unknown>) => waits.push(work), respondWith: (response: Promise<Response>) => { answer = response; } });
    const settled = answer ? await answer.then((response) => ({ response }), (error: unknown) => ({ error })) : undefined;
    while (waits.length) await waits.shift();
    return { handled: answer !== undefined, response: settled && "response" in settled ? settled.response : undefined, error: settled && "error" in settled ? settled.error : undefined };
  }
  const get = (path: string, init?: RequestInit) => dispatch("fetch", { request: new Request(path.startsWith("http") ? path : `${ORIGIN}${path}`, init) });
  const kept = () => [...(stores.get("omb-suyuan-assets-v1")?.entries.keys() ?? [])].map((url) => new URL(url).pathname);
  return { worker, listeners, stores, network, caches, dispatch, get, kept };
}

describe("the bundle's hashed files", () => {
  it("come from the network once, then from the device", async () => {
    const sw = boot();
    const first = await sw.get("/assets/App-BaJV5cNd.js");
    expect(first.handled).toBe(true);
    expect(await first.response!.text()).toBe("body of /assets/App-BaJV5cNd.js");
    expect(sw.network).toHaveBeenCalledTimes(1);
    expect(sw.kept()).toEqual(["/assets/App-BaJV5cNd.js"]);

    for (let n = 0; n < 3; n++) expect(await (await sw.get("/assets/App-BaJV5cNd.js")).response!.text()).toBe("body of /assets/App-BaJV5cNd.js");
    expect(sw.network, "no second trip").toHaveBeenCalledTimes(1);
  });

  it("are every file under /assets/: public/ has no such folder, so none is a name that could change its content", () => {
    expect(existsSync(join(ROOT, "public", "assets"))).toBe(false);
    expect(existsSync(join(ROOT, "public", "suyuan-push-sw.js"))).toBe(true);
  });

  it("never keeps the page the server answers a missing file with, an error, or a reply from elsewhere", async () => {
    const replies: Record<string, Response> = {
      "/assets/gone-0000.js": sameOrigin("<!doctype html>", { headers: { "content-type": "text/html" } }),
      "/assets/broken-1111.js": sameOrigin("bad gateway", { status: 502 }),
      "/assets/part-2222.woff2": sameOrigin("part", { status: 206 }),
      "/assets/far-3333.js": sameOrigin("", { type: "opaque" }),
    };
    const sw = boot({ network: async (request) => replies[new URL(request.url).pathname]! });
    for (const [path, reply] of Object.entries(replies)) {
      const answered = await sw.get(path);
      expect(answered.response, path).toBe(reply);
    }
    expect(sw.kept()).toEqual([]);
  });

  it("keeps a bounded number, dropping the oldest", async () => {
    const sw = boot();
    for (let n = 0; n < 365; n++) await sw.get(`/assets/chunk-${n}.js`);
    const kept = sw.kept();
    expect(kept).toHaveLength(360);
    expect(kept[0]).toBe("/assets/chunk-5.js");
    expect(kept.at(-1)).toBe("/assets/chunk-364.js");
  });

  it("still answer from the network where the device gives no storage", async () => {
    const sw = boot({ storage: "none" });
    for (let n = 0; n < 2; n++) expect(await (await sw.get("/assets/App-BaJV5cNd.js")).response!.text()).toBe("body of /assets/App-BaJV5cNd.js");
    expect(sw.network).toHaveBeenCalledTimes(2);
  });

  it("fail as the network fails, keeping nothing", async () => {
    const sw = boot({ network: async () => { throw new TypeError("Load failed"); } });
    const answered = await sw.get("/assets/App-BaJV5cNd.js");
    expect(answered.error).toBeInstanceOf(TypeError);
    expect(sw.kept()).toEqual([]);
  });
});

describe("everything else", () => {
  it("never passes through the worker: the page, the API, the live stream, sign-in, its own script", async () => {
    const sw = boot();
    const untouched = [
      "/", "/index.html", "/pair", "/pair?code=123456", "/rail", "/settings", "/api/threads", "/api/events", "/api/suyuan/web-push/subscribe", "/api/assets/x.js",
      "/suyuan-push-sw.js", "/manifest.webmanifest", "/app-icon-192.png", "/assets", "/assetsx/app.js", "/.well-known/assets/x",
      "https://cdn.example/assets/app-1a2b.js",
    ];
    for (const path of untouched) expect((await sw.get(path)).handled, path).toBe(false);
    expect((await sw.get("/assets/app-1a2b.js", { method: "POST" })).handled).toBe(false);
    expect((await sw.get("/assets/app-1a2b.js", { method: "HEAD" })).handled).toBe(false);
    expect(sw.network).not.toHaveBeenCalled();
    expect(sw.caches.open).not.toHaveBeenCalled();
  });
});

describe("the worker's own life", () => {
  it("takes over at once, and clears the file stores of earlier versions and no one else's", async () => {
    const sw = boot();
    await sw.dispatch("install");
    expect(sw.worker.skipWaiting).toHaveBeenCalledTimes(1);
    for (const name of ["omb-suyuan-assets-v0", "omb-suyuan-assets-v1", "omb-suyuan-assets-old", "someone-elses"]) sw.stores.set(name, new FakeCache());
    await sw.dispatch("activate");
    expect(sw.worker.clients.claim).toHaveBeenCalledTimes(1);
    expect([...sw.stores.keys()]).toEqual(["omb-suyuan-assets-v1", "someone-elses"]);
  });

  it("still takes over where the device gives no storage", async () => {
    const sw = boot();
    sw.caches.keys = async () => { throw new Error("no cache storage"); };
    await sw.dispatch("activate");
    expect(sw.worker.clients.claim).toHaveBeenCalledTimes(1);
  });
});

describe("push and its tap", () => {
  const push = (payload: unknown) => ({ data: { json: () => payload, text: () => String(payload) } });

  it("shows every push, with the conversation it is about", async () => {
    const sw = boot();
    await sw.dispatch("push", push({ title: "荔枝", body: "做完了", tag: "t1", botId: "b1", threadId: "t1" }));
    expect(sw.worker.registration.showNotification).toHaveBeenCalledWith("荔枝", { body: "做完了", tag: "t1", renotify: true, silent: false, icon: "/app-icon-192.png", data: { botId: "b1", threadId: "t1" } });
    await sw.dispatch("push", { data: { json: () => { throw new Error("not JSON"); }, text: () => "plain words" } });
    expect(sw.worker.registration.showNotification).toHaveBeenLastCalledWith("OpenMausBot", expect.objectContaining({ body: "plain words", renotify: false }));
    await sw.dispatch("push", { data: null });
    expect(sw.worker.registration.showNotification).toHaveBeenCalledTimes(3);
  });

  it("brings the open page forward to that conversation, or opens one", async () => {
    const sw = boot();
    const notification = { close: vi.fn(), data: { botId: "b 1", threadId: "t/1" } };
    await sw.dispatch("notificationclick", { notification });
    expect(notification.close).toHaveBeenCalledTimes(1);
    expect(sw.worker.clients.openWindow).toHaveBeenCalledWith("/?pushBot=b%201&pushThread=t%2F1");

    const page = { focused: true, focus: vi.fn(async () => {}), postMessage: vi.fn() };
    sw.worker.clients.matchAll.mockResolvedValue([{ focused: false }, page]);
    await sw.dispatch("notificationclick", { notification });
    expect(page.focus).toHaveBeenCalledTimes(1);
    expect(page.postMessage).toHaveBeenCalledWith({ type: "suyuan-push-open", botId: "b 1", threadId: "t/1" });
    expect(sw.worker.clients.openWindow).toHaveBeenCalledTimes(1);
  });
});
