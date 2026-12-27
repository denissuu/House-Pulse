// House Pulse panel service worker.
//
// Only the browser panel registers this file (browser.js: `startBrowserPanel`), so the Android and iOS
// apps never touch it. It keeps the panel's own shell (HTML, JS, CSS, fonts, icons) available when the
// computer is offline; nothing under /api/ is ever cached, so live data still comes from the agent.

const CACHE = 'house-pulse-shell-v1';

function isCacheable(url) {
  if (url.origin !== self.location.origin) return false;
  const base = new URL('./', self.location).pathname;
  if (!url.pathname.startsWith(base)) return false;
  if (url.pathname.includes('/api/') || url.pathname.includes('/agent/')) return false;
  if (url.pathname.endsWith('/sw.js')) return false;
  return true;
}

function cacheKey(request) {
  // The panel shell files are the same across query strings (`?v=`, cache busters in tests).
  return new URL(request.url).pathname;
}

self.addEventListener('install', event => {
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(key => key.startsWith('house-pulse-shell-') && key !== CACHE).map(key => caches.delete(key))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (!isCacheable(url)) return;

  if (request.mode === 'navigate') {
    // Navigation: fresh index first so a new panel version is picked up at once; the cache is the offline fallback.
    event.respondWith(
      fetch(request)
        .then(response => {
          if (response.ok) caches.open(CACHE).then(cache => cache.put(cacheKey(request), response.clone())).catch(() => {});
          return response;
        })
        .catch(async () => (await caches.match(url.pathname)) || (await caches.match(new URL('./', self.location).pathname)) || Response.error())
    );
    return;
  }

  // Static panel files: serve the cached copy when present and refresh it in the background.
  event.respondWith(
    caches.open(CACHE).then(async cache => {
      const cached = await cache.match(cacheKey(request));
      const network = fetch(request)
        .then(response => {
          if (response.ok) cache.put(cacheKey(request), response.clone()).catch(() => {});
          return response;
        })
        .catch(() => null);
      if (cached) {
        event.waitUntil(network);
        return cached;
      }
      const response = await network;
      return response || Response.error();
    })
  );
});
