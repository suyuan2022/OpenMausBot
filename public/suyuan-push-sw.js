// suyuan fork: shows the server's Web Push notifications (server/suyuan/web-push.ts) and opens their conversation on a
// tap, and keeps the bundle's hashed files and the app's page on the device. Its fetch handler answers two things:
// same-origin GET /assets/*, and a navigation to "/" (the app's page, with or without a notification's query).
// /pair, /home, /desktop-viewer, /api/*, the live stream and sign-in never pass through it.
//
// The page (12-03): over a slow relay the page itself cost a full round trip before any script ran. A navigation to "/"
// is answered from the device at once while the network's copy is read behind it. When that copy differs (a release),
// it replaces the kept one and the open page is told ("suyuan-page-updated": src/suyuan/page-update.ts reloads it if
// it has only just opened, else the next start has it). A kept page that names a file the server no longer has can
// never trap anyone: the missing file drops the kept page and tells the open page to reload from the network
// ("suyuan-page-stale"); when the missing file is a script, nothing may be running there to hear it, so the script's
// own answer is one line that reloads the page once.
const ASSET_CACHE_PREFIX = "omb-suyuan-assets-";
const ASSET_CACHE = `${ASSET_CACHE_PREFIX}v1`;
const PAGE_CACHE_PREFIX = "omb-suyuan-page-";
const PAGE_CACHE = `${PAGE_CACHE_PREFIX}v1`;
const MEDIA_CACHE_PREFIX = "omb-suyuan-media-";
const MEDIA_CACHE = `${MEDIA_CACHE_PREFIX}v1`;
// One page whatever the query: "/?pushBot=…" is the same document.
const PAGE_KEY = "/";
// One build has about 300 hashed files; keep enough headroom for a whole release plus a few previous entries so the
// entry bundles are not evicted early.
const ASSET_CACHE_MAX = 360;
const QUOTA_EVICT_BATCH = 32;
// Local image & avatar cache (suyuan fork): capped at 1 GB / 1,500 entries, oldest-first eviction, wiped on sign-out or /pair.
const MEDIA_CACHE_MAX_BYTES = 1024 * 1024 * 1024;
const MEDIA_CACHE_MAX_ENTRIES = 1500;
const MEDIA_EVICT_BATCH = 16;
const MESSAGE_IMAGE_PATH = /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/image$/;
const MESSAGE_FILE_PATH = /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/file$/;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil((async () => {
  await self.clients.claim();
  try {
    const names = await caches.keys();
    const old = (name) =>
      (name.startsWith(ASSET_CACHE_PREFIX) && name !== ASSET_CACHE) ||
      (name.startsWith(PAGE_CACHE_PREFIX) && name !== PAGE_CACHE) ||
      (name.startsWith(MEDIA_CACHE_PREFIX) && name !== MEDIA_CACHE);
    await Promise.all(names.filter(old).map((name) => caches.delete(name)));
  } catch {
    // No cache storage here (a private window): nothing to clear.
  }
})()));

async function keepAsset(request, response) {
  try {
    const cache = await caches.open(ASSET_CACHE);
    try {
      await cache.put(request, response.clone());
    } catch {
      const oldest = (await cache.keys()).slice(0, QUOTA_EVICT_BATCH);
      if (!oldest.length) return;
      await Promise.all(oldest.map((old) => cache.delete(old)));
      await cache.put(request, response);
    }
    const kept = await cache.keys();
    await Promise.all(kept.slice(0, Math.max(0, kept.length - ASSET_CACHE_MAX)).map((old) => cache.delete(old)));
  } catch {
    // Storage full or refused: the file was still answered from the network.
  }
}

async function assetFirst(event) {
  const { request } = event;
  try {
    const held = await (await caches.open(ASSET_CACHE)).match(request, { ignoreVary: true });
    if (held) return held;
  } catch {
    // No cache storage here: the network answers.
  }
  const response = await fetch(request);
  // The server answers a file it does not have with the page (200, text/html): never kept under the file's URL.
  const page = (response.headers.get("content-type") || "").toLowerCase().includes("text/html");
  if (response.status === 200 && response.type === "basic" && !page) event.waitUntil(keepAsset(request, response.clone()));
  // A file the server no longer has: the page that named it is from an earlier release.
  else if (page || response.status === 404) {
    const dropped = dropPage();
    event.waitUntil(dropped);
    if (request.destination === "script" && await dropped) return new Response(RELOAD_ONCE, { headers: { "content-type": "text/javascript", "cache-control": "no-store" } });
  }
  return response;
}

async function tellPages(type) {
  const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  for (const page of pages) page.postMessage({ type });
}

// What a kept page's missing script is answered with: the page reloads from the network, once per tab (the same mark
// src/suyuan/page-update.ts leaves, so the message and this line never reload it twice).
const RELOAD_ONCE = 'try{const k="suyuan:page-reloaded",t="suyuan-page-stale",d=(sessionStorage.getItem(k)||"").split(",").filter(Boolean);if(!d.includes(t)){sessionStorage.setItem(k,d.concat(t).join(","));location.reload()}}catch{}';

/** Tells the pages now and once more shortly after: the page a navigation is opening exists only once its document
 * does, which on a fast network is after the network's copy has been read. A page acts on each kind once. */
async function tellOpeningPage(type) {
  await tellPages(type);
  await new Promise((resolve) => setTimeout(resolve, 1500));
  await tellPages(type);
}

/** The kept page is from a release whose files are gone: the next navigation reads the network, and so does the open
 * page. Answers whether there was a kept page to drop. */
async function dropPage() {
  try {
    if (!await (await caches.open(PAGE_CACHE)).delete(PAGE_KEY)) return false;
    await tellPages("suyuan-page-stale");
    return true;
  } catch {
    // No cache storage here: there was no kept page.
    return false;
  }
}

/** The app's page and nothing else: never a redirect (to sign-in, to another host), an error or another kind of file. */
function isPage(response) {
  return response.status === 200 && response.type === "basic" && !response.redirected && (response.headers.get("content-type") || "").toLowerCase().includes("text/html");
}

/** Reads the page from the network, past the browser's own cache, and keeps it; `heldText` is what the device had. */
async function refreshPage(heldText) {
  const response = await fetch(PAGE_KEY, { cache: "no-store", credentials: "same-origin" });
  if (!isPage(response)) return response;
  try {
    const text = await response.clone().text();
    const before = await heldText;
    if (text === before) return response;
    await (await caches.open(PAGE_CACHE)).put(PAGE_KEY, response.clone());
    if (before !== undefined) await tellOpeningPage("suyuan-page-updated");
  } catch {
    // Storage full or refused: the page was still answered from the network.
  }
  return response;
}

async function pageFirst(event) {
  let held;
  try {
    held = await (await caches.open(PAGE_CACHE)).match(PAGE_KEY);
  } catch {
    // No cache storage here: the network answers.
  }
  if (!held) return refreshPage();
  // Offline or a failing server: the kept page still opens, and the app says it cannot connect.
  // Its text is read from a copy made now: the browser takes the answer's own body, and a copy made after that fails.
  event.waitUntil(refreshPage(held.clone().text()).catch(() => {}));
  return held;
}

function isMediaUrl(url) {
  return (
    url.pathname.startsWith("/api/attachments/") ||
    MESSAGE_IMAGE_PATH.test(url.pathname) ||
    (MESSAGE_FILE_PATH.test(url.pathname) && url.searchParams.get("preview") === "1")
  );
}

function isCacheableImage(response) {
  if (response.status !== 200 || response.type !== "basic") return false;
  const contentType = (response.headers.get("content-type") || "").toLowerCase();
  if (!contentType.startsWith("image/")) return false;
  const cacheControl = (response.headers.get("cache-control") || "").toLowerCase();
  return !cacheControl.includes("no-store");
}

function responseBytes(response) {
  const header = Number(response?.headers?.get("content-length") || 0);
  return Number.isFinite(header) && header > 0 ? header : 0;
}

async function keepMedia(request, response) {
  try {
    const cache = await caches.open(MEDIA_CACHE);
    try {
      await cache.put(request, response.clone());
    } catch {
      const oldest = (await cache.keys()).slice(0, MEDIA_EVICT_BATCH);
      if (!oldest.length) return;
      await Promise.all(oldest.map((old) => cache.delete(old)));
      await cache.put(request, response);
    }
    const keys = await cache.keys();
    let dropCount = Math.max(0, keys.length - MEDIA_CACHE_MAX_ENTRIES);
    if (dropCount > 0) {
      await Promise.all(keys.slice(0, dropCount).map((old) => cache.delete(old)));
    }
    const remaining = keys.slice(dropCount);
    const sizes = await Promise.all(remaining.map(async (key) => responseBytes(await cache.match(key))));
    let total = sizes.reduce((sum, n) => sum + n, 0);
    for (let i = 0; i < remaining.length && total > MEDIA_CACHE_MAX_BYTES; i++) {
      await cache.delete(remaining[i]);
      total -= sizes[i];
    }
  } catch {
    // Storage full or refused: the image was still answered from the network.
  }
}

async function mediaFirst(event) {
  const { request } = event;
  try {
    const held = await (await caches.open(MEDIA_CACHE)).match(request, { ignoreVary: true });
    if (held) return held;
  } catch {
    // No cache storage here: the network answers.
  }
  const response = await fetch(request);
  if (isCacheableImage(response)) event.waitUntil(keepMedia(request, response.clone()));
  return response;
}

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "suyuan-clear-media") {
    event.waitUntil(caches.delete(MEDIA_CACHE).catch(() => {}));
  }
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (request.mode === "navigate" && url.pathname === "/pair") {
    event.waitUntil(caches.delete(MEDIA_CACHE).catch(() => {}));
    return;
  }
  if (request.mode === "navigate" && url.pathname === "/") return event.respondWith(pageFirst(event));
  if (url.pathname.startsWith("/assets/")) return event.respondWith(assetFirst(event));
  if (isMediaUrl(url)) event.respondWith(mediaFirst(event));
});

self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    payload = { body: event.data ? event.data.text() : "" };
  }
  // iOS takes push away from a page that receives one without showing it, so every push shows something.
  event.waitUntil(self.registration.showNotification(payload.title || "OpenMausBot", {
    body: payload.body || "",
    tag: payload.tag,
    renotify: Boolean(payload.tag),
    silent: Boolean(payload.silent),
    icon: payload.icon || "/app-icon-192.png",
    data: { botId: payload.botId, threadId: payload.threadId },
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { botId, threadId } = event.notification.data || {};
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const page = pages.find((one) => one.focused) || pages[0];
    if (page) {
      try {
        await page.focus();
        if (botId && threadId) page.postMessage({ type: "suyuan-push-open", botId, threadId });
        return;
      } catch {
        // A page this browser won't bring forward: open a fresh one instead.
      }
    }
    const query = botId && threadId ? `?pushBot=${encodeURIComponent(botId)}&pushThread=${encodeURIComponent(threadId)}` : "";
    await self.clients.openWindow(`/${query}`);
  })());
});
