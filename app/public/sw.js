/**
 * Quran Recite2Text - Offline Progressive Web App Service Worker
 * Provides complete offline caching for:
 *  - Static app shell, icons, and Quranic fonts
 *  - Canonical Quran mushaf word files (114 Surah JSONs + surahs metadata)
 */

const CACHE_NAME = 'quran-recite2text-v3';

const STATIC_ASSETS = [
  '/',
  '/index.html',
  '/manifest.webmanifest',
  '/theme-init.js',
  '/favicon.png',
  '/logo.png',
  '/fonts/Cairo-arabic.woff2',
  '/fonts/Cairo-latin.woff2',
  '/fonts/JetBrainsMono-400.woff2',
  '/fonts/AmiriQuran.woff2'
];

const QURAN_MUSHAF_ASSETS = [
  '/quran/surahs.json',
  ...Array.from({ length: 114 }, (_, i) => `/quran/${i + 1}.json`)
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      // 1. Cache critical app shell assets
      try {
        await cache.addAll(STATIC_ASSETS);
      } catch (err) {
        console.debug('ServiceWorker app shell precache warning:', err);
      }

      // 2. Keep the scripts and styles the page names. On the first visit they
      // load before this worker runs, so without this the next start offline
      // had the page but not its code.
      await precachePageAssets(cache);

      // 3. Pre-cache all 114 Quran Surah word JSONs for 100% offline mushaf operation
      const mushafPromises = QURAN_MUSHAF_ASSETS.map((url) =>
        fetch(url)
          .then((res) => {
            if (res.ok) return cache.put(url, res);
          })
          .catch((err) => {
            console.debug(`Precache failed for ${url}:`, err);
          })
      );
      await Promise.allSettled(mushafPromises);
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        // The alignment models (about 84 MB) are kept by webAlignerAssets.ts, not by this file.
        keys.filter((key) => key !== CACHE_NAME && !key.startsWith('qrtt-')).map((key) => caches.delete(key))
      );
    }).then(() => self.clients.claim())
  );
});

/** The host answers a missing file with the HTML page; that must never be stored as a script or font. */
function isCacheable(response) {
  if (!response || response.status !== 200) return false;
  return !(response.headers.get('content-type') || '').includes('text/html');
}

function pageAssetPaths(html) {
  return [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map((found) => found[1]))];
}

async function precachePageAssets(cache, html) {
  const content = html ?? await (await cache.match('/index.html'))?.text();
  if (!content) return;
  await Promise.allSettled(pageAssetPaths(content).map(async (url) => {
    if (await cache.match(url)) return;
    const response = await fetch(url);
    if (isCacheable(response)) await cache.put(url, response);
  }));
}

/**
 * Keeps the newest page for offline starts. When a new version was published,
 * its scripts have new names, so the old ones are removed.
 */
async function rememberPage(response) {
  const cache = await caches.open(CACHE_NAME);
  const previous = await cache.match('/index.html');
  const html = await response.clone().text();
  const changed = previous ? (await previous.text()) !== html : false;
  const keepAssets = new Set(
    pageAssetPaths(html).map((path) => new URL(path, self.location.origin).href)
  );
  const oldAssets = changed
    ? (await cache.keys()).filter((entry) => {
        const pathname = new URL(entry.url).pathname;
        return pathname.startsWith('/assets/') && !keepAssets.has(entry.url);
      })
    : [];
  await Promise.all([
    cache.put('/', response.clone()),
    cache.put('/index.html', response.clone()),
  ]);
  if (changed && keepAssets.size > 0) {
    await precachePageAssets(cache, html);
  }
  await Promise.all(oldAssets.map((entry) => cache.delete(entry)));
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  // Blob URLs, data URIs, Tauri IPC, or cross-origin requests (e.g. Hugging Face) bypass the service worker
  if (req.url.startsWith('blob:') || req.url.startsWith('data:') || req.url.includes('tauri:')) {
    return;
  }
  let reqUrl;
  try {
    reqUrl = new URL(req.url);
  } catch {
    return;
  }
  if (reqUrl.origin !== self.location.origin) {
    return;
  }

  // Cache-first for Quran mushaf JSONs, fonts, and static assets
  const isMushaf = req.url.includes('/quran/');
  const isFontOrAsset = req.destination === 'font' || req.destination === 'image' || req.url.includes('/fonts/');
  // Built scripts and styles carry a content hash in their name and never change.
  const isBuildAsset = reqUrl.pathname.startsWith('/assets/');

  if (isMushaf || isFontOrAsset || isBuildAsset) {
    event.respondWith(
      caches.match(req).then((cached) => {
        if (cached) return cached;
        return fetch(req).then((response) => {
          if (isCacheable(response)) {
            const clone = response.clone();
            event.waitUntil(
              caches.open(CACHE_NAME)
                .then((cache) => cache.put(req, clone))
                .catch((err) => console.debug('Asset cache failed:', err))
            );
          }
          return response;
        });
      })
    );
    return;
  }

  // Network-first for navigation requests, fallback to cached index.html only for HTML navigations
  if (req.mode === 'navigate') {
    event.respondWith(
      fetch(req).then((response) => {
        const isPage = (response.headers.get('content-type') || '').includes('text/html');
        if (response.ok && !response.redirected && isPage) {
          const copy = response.clone();
          event.waitUntil(rememberPage(copy).catch((err) => console.debug('Page cache failed:', err)));
        }
        return response;
      }).catch(() => caches.match(req)
        .then((cached) => cached || caches.match('/index.html'))
        .then((cached) => cached || Response.error()))
    );
    return;
  }

  // Network-first for the rest. A riwayah that was opened once also opens offline, and so does the
  // alignment engine once it was used.
  const keepForOffline = reqUrl.pathname.startsWith('/riwayat/') || reqUrl.pathname.startsWith('/wasm/');
  event.respondWith(
    fetch(req).then((response) => {
      if (keepForOffline && isCacheable(response)) {
        const copy = response.clone();
        event.waitUntil(caches.open(CACHE_NAME)
          .then((cache) => cache.put(req, copy))
          .catch((err) => console.debug('Offline cache failed:', err)));
      }
      return response;
    }).catch(() => caches.match(req).then((cached) => cached || Response.error()))
  );
});
