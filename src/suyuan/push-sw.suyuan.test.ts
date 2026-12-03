// suyuan fork: the push worker keeps the bundle's hashed files on the device and stands in front of nothing else.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const SOURCE = readFileSync(join(ROOT, "public", "suyuan-push-sw.js"), "utf8");
const ORIGIN = "https://bot.example";

/** The worker keeps the bundle's files under their requests and the app's page under the path "/". */
const keyOf = (request: Request | string) => (typeof request === "string" ? request : request.url);

class FakeCache {
  entries = new Map<string, Response>();
  async match(request: Request | string) { return this.entries.get(keyOf(request))?.clone(); }
  async put(request: Request | string, response: Response) { this.entries.set(keyOf(request), response); }
  async keys() { return [...this.entries.keys()].map((url) => new Request(url)); }
  async delete(request: Request | string) { return this.entries.delete(keyOf(request)); }
}

/** A response as a same-origin fetch gives it to a worker. */
function sameOrigin(body: string, init: ResponseInit & { type?: string } = {}): Response {
  const response = new Response(body, { status: 200, headers: { "content-type": "text/javascript" }, ...init });
  Object.defineProperty(response, "type", { value: init.type ?? "basic" });
  return response;
}

type Listener = (event: Record<string, unknown>) => void;

function boot(options: { storage?: "none"; network?: (request: Request | string, init?: RequestInit) => Promise<Response> } = {}) {
  const listeners: Record<string, Listener> = {};
  const stores = new Map<string, FakeCache>();
  const network = vi.fn(options.network ?? (async (request: Request | string) => sameOrigin(`body of ${new URL(keyOf(request), ORIGIN).pathname}`)));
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
    // A browser takes a navigation's answer the moment it has it, before the work the worker left running reads anything.
    const text = (event.request as { mode?: string } | undefined)?.mode === "navigate" && settled && "response" in settled ? await settled.response.text() : undefined;
    while (waits.length) await waits.shift();
    return { handled: answer !== undefined, response: settled && "response" in settled ? settled.response : undefined, text, error: settled && "error" in settled ? settled.error : undefined };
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
    const sw = boot({ network: async (request) => replies[new URL(keyOf(request), "https://bot.example").pathname]! });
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

describe("the app's page", () => {
  const PAGE_STORE = "omb-suyuan-page-v1";
  const html = (body: string, init: ResponseInit & { type?: string; redirected?: boolean } = {}) => {
    const response = sameOrigin(body, { headers: { "content-type": "text/html" }, ...init });
    if (init.redirected) Object.defineProperty(response, "redirected", { value: true });
    return response;
  };
  /** A navigation, which a test's Request cannot be made as. */
  const open = (sw: ReturnType<typeof boot>, path = "/") => sw.dispatch("fetch", { request: { url: `${ORIGIN}${path}`, method: "GET", mode: "navigate" } });
  const kept = async (sw: ReturnType<typeof boot>) => (await sw.stores.get(PAGE_STORE)?.match("/"))?.text();
  const pages = (sw: ReturnType<typeof boot>) => {
    const page = { postMessage: vi.fn() };
    sw.worker.clients.matchAll.mockResolvedValue([page]);
    return page.postMessage;
  };

  it("comes from the network the first time and from the device after, with no wait for the network", async () => {
    const sw = boot({ network: async () => html("<div id=root></div> build 1") });
    const first = await open(sw);
    expect(first.handled).toBe(true);
    expect(first.text).toBe("<div id=root></div> build 1");
    expect(sw.network).toHaveBeenCalledTimes(1);
    expect(sw.network.mock.calls[0]).toEqual(["/", { cache: "no-store", credentials: "same-origin" }]);
    let answer!: (response: Response) => void;
    sw.network.mockImplementation(() => new Promise<Response>((resolve) => { answer = resolve; }));
    const waits: Promise<unknown>[] = [];
    let response!: Promise<Response>;
    sw.listeners.fetch!({ request: { url: `${ORIGIN}/`, method: "GET", mode: "navigate" }, waitUntil: (work: Promise<unknown>) => waits.push(work), respondWith: (given: Promise<Response>) => { response = given; } });
    expect(await (await response).text(), "answered while the network has not").toBe("<div id=root></div> build 1");
    answer(html("<div id=root></div> build 1"));
    await Promise.all(waits);
  });

  it("is one page whatever the query: a tapped notification's start opens from the device too", async () => {
    const sw = boot({ network: async () => html("page") });
    await open(sw);
    const pushed = await open(sw, "/?pushBot=b1&pushThread=t1");
    expect(pushed.text).toBe("page");
    expect([...sw.stores.get(PAGE_STORE)!.entries.keys()]).toEqual(["/"]);
  });

  it("takes a release in behind the start that still showed the old page, and tells the open page", async () => {
    let build = 1;
    const sw = boot({ network: async () => html(`build ${build}`) });
    await open(sw);
    const told = pages(sw);
    await open(sw);
    expect(told, "nothing changed: nobody is told").not.toHaveBeenCalled();
    build = 2;
    // The page this start opens does not exist yet when the network's copy has been read: it is told a moment later.
    sw.worker.clients.matchAll.mockResolvedValueOnce([]);
    vi.useFakeTimers();
    const opening = open(sw);
    await vi.advanceTimersByTimeAsync(1_400);
    expect(told).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(200);
    vi.useRealTimers();
    const start = await opening;
    expect(start.text, "this start showed what the device had").toBe("build 1");
    expect(await kept(sw)).toBe("build 2");
    expect(told.mock.calls).toEqual([[{ type: "suyuan-page-updated" }]]);
    expect((await open(sw)).text).toBe("build 2");
  });

  it("never keeps anything but the app's own page", async () => {
    for (const answer of [html("moved", { redirected: true }), html("error", { status: 500 }), html("other host", { type: "cors" }), sameOrigin("not a page"), html("gone", { status: 404 })]) {
      const sw = boot({ network: async () => answer.clone() });
      const first = await open(sw);
      expect(first.response!.status, "still answered").toBe(answer.status);
      expect(await kept(sw)).toBeUndefined();
    }
  });

  it("still opens from the device when the network fails, and fails as the network fails when nothing is kept", async () => {
    let online = true;
    const sw = boot({ network: async () => { if (!online) throw new TypeError("offline"); return html("page"); } });
    await open(sw);
    online = false;
    expect((await open(sw)).text).toBe("page");
    const cold = boot({ network: async () => { throw new TypeError("offline"); } });
    expect((await open(cold)).error).toBeInstanceOf(TypeError);
  });

  it("answers from the network where the device gives no storage", async () => {
    const sw = boot({ storage: "none", network: async () => html("page") });
    expect((await open(sw)).text).toBe("page");
    expect((await open(sw)).text).toBe("page");
    expect(sw.network).toHaveBeenCalledTimes(2);
  });

  it("is dropped the moment it names a file the server no longer has, so nobody stays on an old release", async () => {
    const sw = boot({ network: async (request: Request | string) => (typeof request === "string" ? html("old page") : html("the page, in place of a missing file")) });
    await open(sw);
    const told = pages(sw);
    await sw.get("/assets/app-OLD.js");
    expect(await kept(sw)).toBeUndefined();
    expect(told).toHaveBeenCalledWith({ type: "suyuan-page-stale" });
    told.mockClear();
    await sw.get("/assets/app-OLD-2.js");
    expect(told, "told once: there is no kept page left to drop").not.toHaveBeenCalled();
  });

  it("answers a kept page's missing script with one line that reloads the page: nothing else runs there to hear the worker", async () => {
    const sw = boot({ network: async (request: Request | string) => (typeof request === "string" ? html("old page") : html("the page, in place of a missing file")) });
    const script = (path: string, destination = "script") => sw.dispatch("fetch", { request: { url: `${ORIGIN}${path}`, method: "GET", destination } });
    await open(sw);
    const first = await script("/assets/index-OLD.js");
    expect(first.response!.headers.get("content-type")).toBe("text/javascript");
    const line = await first.response!.text();
    expect(line).toContain("location.reload()");
    // Once per tab, under the mark the page's own listener leaves (src/suyuan/page-update.ts).
    const session = new Map<string, string>([["suyuan:page-reloaded", "suyuan-page-updated"]]);
    const run = () => {
      const reload = vi.fn();
      new Function("sessionStorage", "location", line)({ getItem: (key: string) => session.get(key) ?? null, setItem: (key: string, value: string) => session.set(key, value) }, { reload });
      return reload;
    };
    expect(run()).toHaveBeenCalledTimes(1);
    expect(session.get("suyuan:page-reloaded")).toBe("suyuan-page-updated,suyuan-page-stale");
    expect(run(), "a server that keeps answering so cannot loop the tab").not.toHaveBeenCalled();
    expect(await kept(sw)).toBeUndefined();
    // No kept page named this one (the page came from the network): the network's answer, as upstream has it.
    expect(await (await script("/assets/index-OLD.js")).response!.text()).toBe("the page, in place of a missing file");
    await open(sw);
    expect(await (await script("/assets/theme-OLD.css", "style")).response!.text(), "only a script can reload a page").toBe("the page, in place of a missing file");
  });

  it("leaves every other navigation to the network: sign-in, the home screen, the desktop viewer, any other path", async () => {
    const sw = boot();
    for (const path of ["/pair", "/pair?code=123456", "/home", "/desktop-viewer", "/index.html", "/settings", "/api/bots"]) expect((await open(sw, path)).handled, path).toBe(false);
    expect((await sw.dispatch("fetch", { request: { url: "https://elsewhere.example/", method: "GET", mode: "navigate" } })).handled).toBe(false);
    expect((await sw.dispatch("fetch", { request: { url: `${ORIGIN}/`, method: "POST", mode: "navigate" } })).handled).toBe(false);
    expect(sw.network).not.toHaveBeenCalled();
  });
});

describe("everything else", () => {
  it("never passes through the worker: a script's read of the page, the API, the live stream, sign-in, its own script", async () => {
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
    for (const name of ["omb-suyuan-assets-v0", "omb-suyuan-assets-v1", "omb-suyuan-assets-old", "omb-suyuan-page-v0", "omb-suyuan-page-v1", "omb-suyuan-media-v0", "omb-suyuan-media-v1", "someone-elses"]) sw.stores.set(name, new FakeCache());
    await sw.dispatch("activate");
    expect(sw.worker.clients.claim).toHaveBeenCalledTimes(1);
    expect([...sw.stores.keys()]).toEqual(["omb-suyuan-assets-v1", "omb-suyuan-page-v1", "omb-suyuan-media-v1", "someone-elses"]);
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

describe("local image and avatar cache", () => {
  it("caches avatars and chat preview images on first load, serves cached copies without network, skips no-store/non-image, and clears on /pair or sign-out", async () => {
    const sw = boot({
      network: async (request) => {
        const u = new URL(typeof request === "string" ? request : request.url, ORIGIN);
        if (u.pathname.endsWith(".mp3")) return sameOrigin("audio", { headers: { "content-type": "audio/mpeg", "cache-control": "private, no-store" } });
        if (u.searchParams.get("ref") === "9") return sameOrigin("team-secret", { headers: { "content-type": "image/png", "cache-control": "private, no-store" } });
        return sameOrigin(`img:${u.pathname}`, { headers: { "content-type": "image/webp", "cache-control": "private, max-age=31536000, immutable", "content-length": "1024" } });
      },
    });
    const paths = [
      "/api/attachments/lizhi-avatar.webp",
      "/api/threads/t1/messages/m1/image",
      "/api/threads/t1/messages/m2/file?preview=1&ref=0",
    ];
    for (const path of paths) {
      const first = await sw.get(path);
      expect(first.handled, path).toBe(true);
      expect(await first.response!.text()).toContain("img:");
    }
    expect(sw.network).toHaveBeenCalledTimes(3);
    for (const path of paths) {
      const second = await sw.get(path);
      expect(second.handled, path).toBe(true);
      expect(await second.response!.text()).toContain("img:");
    }
    expect(sw.network, "cached images hit local storage without touching network").toHaveBeenCalledTimes(3);

    // Audio and no-store team images are never cached.
    await sw.get("/api/attachments/voice.mp3");
    await sw.get("/api/threads/t1/messages/m3/file?preview=1&ref=9");
    expect(sw.stores.get("omb-suyuan-media-v1")?.entries.size).toBe(3);

    // Non-preview file downloads bypass the media cache completely.
    expect((await sw.get("/api/threads/t1/messages/m2/file")).handled).toBe(false);

    // Sign-out message wipes the media cache.
    await sw.dispatch("message", { data: { type: "suyuan-clear-media" } });
    expect(sw.stores.has("omb-suyuan-media-v1")).toBe(false);

    // Re-cache one image, then navigating to /pair wipes it too.
    await sw.get("/api/attachments/lizhi-avatar.webp");
    expect(sw.stores.get("omb-suyuan-media-v1")?.entries.size).toBe(1);
    expect((await sw.dispatch("fetch", { request: { url: `${ORIGIN}/pair`, method: "GET", mode: "navigate" } })).handled).toBe(false);
    expect(sw.stores.has("omb-suyuan-media-v1")).toBe(false);
  });
});
