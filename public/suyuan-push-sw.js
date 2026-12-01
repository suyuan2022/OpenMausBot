// suyuan fork: shows the server's Web Push notifications (server/suyuan/web-push.ts) and opens their conversation on a
// tap, and keeps the bundle's hashed files on the device. Its fetch handler answers same-origin GET /assets/* only:
// the page, /api/*, the live stream and sign-in never pass through it, so a release's new index.html is always read
// from the network and names its own new files.
const ASSET_CACHE_PREFIX = "omb-suyuan-assets-";
const ASSET_CACHE = `${ASSET_CACHE_PREFIX}v1`;
// One build has about 300 hashed files; keep enough headroom for a whole release plus a few previous entries so the
// entry bundles are not evicted early.
const ASSET_CACHE_MAX = 360;
const QUOTA_EVICT_BATCH = 32;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil((async () => {
  await self.clients.claim();
  try {
    const names = await caches.keys();
    await Promise.all(names.filter((name) => name.startsWith(ASSET_CACHE_PREFIX) && name !== ASSET_CACHE).map((name) => caches.delete(name)));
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
  return response;
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin || !url.pathname.startsWith("/assets/")) return;
  event.respondWith(assetFirst(event));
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
