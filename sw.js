/* 光曦星閣 PWA Service Worker — orbit-tower-site
 * 策略（比照 cosmosphere-vip）：
 *   - /api/* 永不攔截（即時資料必須新鮮）
 *   - 頁面導航：network-first，離線退回快取 → offline.html
 *   - 靜態資源：cache-first
 *   - 其餘同源 GET：stale-while-revalidate
 */
const VER = 'snt-pwa-tower-v2';
const STATIC_CACHE = VER + '-static';
const PAGE_CACHE = VER + '-pages';
const PRECACHE = [
  '/offline.html',
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-192.png',
  '/icons/maskable-512.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(STATIC_CACHE).then((c) => c.addAll(PRECACHE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => !k.startsWith(VER)).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

const isStatic = (url) =>
  url.pathname.startsWith('/icons/') ||
  /\.(?:css|js|svg|png|jpg|jpeg|webp|woff2?)$/.test(url.pathname);

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req).then((res) => {
        const copy = res.clone();
        caches.open(PAGE_CACHE).then((c) => c.put(req, copy));
        return res;
      }).catch(() => caches.match(req).then((m) => m || caches.match('/offline.html')))
    );
    return;
  }

  if (isStatic(url)) {
    e.respondWith(
      caches.match(req).then((m) => m || fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(STATIC_CACHE).then((c) => c.put(req, copy));
        }
        return res;
      }))
    );
    return;
  }

  e.respondWith(
    caches.match(req).then((m) => {
      const net = fetch(req).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(PAGE_CACHE).then((c) => c.put(req, copy));
        }
        return res;
      }).catch(() => m);
      return m || net;
    })
  );
});
