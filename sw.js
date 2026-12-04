// Service Worker for 振動検知マップ PWA
// v2: index.html への改名に追従 / 更新がすぐ反映されるようネットワーク優先に変更
var CACHE_NAME = 'vibration-map-v4';
var CACHE_URLS = [
  '/',
  '/index.html',
  '/vibe-music.js',
  '/vibe-visual.js',
  '/manifest.json',
  '/warning.mp3',
  '/icon-192.png',
  '/icon-512.png'
];

self.addEventListener('install', function(e) {
  e.waitUntil(
    caches.open(CACHE_NAME).then(function(cache) {
      // 1つ取得に失敗してもインストール全体を止めない
      return Promise.all(CACHE_URLS.map(function(u) {
        return cache.add(u).catch(function(err) { console.warn('キャッシュ失敗:', u, err); });
      }));
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', function(e) {
  e.waitUntil(
    caches.keys().then(function(keys) {
      return Promise.all(
        keys.filter(function(k) { return k !== CACHE_NAME; })
            .map(function(k) { return caches.delete(k); })
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', function(e) {
  var req = e.request;
  // 外部（Firebase・地図・Suno の API と音声ストリーム）や GET 以外は触らない
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;
  // 音声の部分取得（Range）はブラウザに任せる
  if (req.headers.has('range')) return;

  // ネットワーク優先：最新を取りに行き、圏外のときだけキャッシュを使う
  e.respondWith(
    fetch(req).then(function(res) {
      if (res && res.ok) {
        var copy = res.clone();
        caches.open(CACHE_NAME).then(function(cache) { cache.put(req, copy); });
      }
      return res;
    }).catch(function() {
      return caches.match(req).then(function(hit) {
        return hit || (req.mode === 'navigate' ? caches.match('/index.html') : undefined);
      });
    })
  );
});
