// 番剧录 Service Worker：缓存应用外壳，离线也能打开（数据同步仍需联网）。
const CACHE_NAME = 'zhuifan-v21';
const SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './seed-data.js',
  './xlsx.full.min.js',
  './firebase-config.js',
  './manifest.webmanifest',
  './icon-192.png',
  './icon-512.png',
  './bg.jpg',
  './nav-home.png',
  './nav-catalogue.png',
  './nav-fav.png',
  './nav-watchlist.png',
  './nav-unfinished.png',
  './nav-sequels.png',
  './nav-guide.png',
  './nav-game.png',
  './nav-novel.png',
  './nav-manga.png',
  './nav-stats.png',
  './nav-visits.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // 只处理同源 GET 请求；Firebase / Google 接口一律直连网络。
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;
  event.respondWith(
    caches.match(event.request).then((cached) => {
      const network = fetch(event.request).then((resp) => {
        if (resp && resp.ok) {
          const copy = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return resp;
      }).catch(() => cached);
      return cached || network;
    })
  );
});
