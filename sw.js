// Raise VERSION (here and in index.html) and add to changelog.json on every release
const VERSION = '1.3.2', APP = 'unno-' + VERSION, LIBS = 'unno-libs';
const FILES = ['./', 'index.html', 'lan.js', 'manifest.json', 'icon.svg', 'icon-192.png', 'icon-512.png', 'huli-ka-balbon.svg', 'changelog.json', './vendor/zxing-wasm/LICENSE', './vendor/zxing-wasm/reader/index.js', './vendor/zxing-wasm/reader/zxing_reader.wasm'];
const QR_LIBS = [
  'https://cdn.jsdelivr.net/npm/qrcode-generator@1.4.4/qrcode.js'
];

self.addEventListener('install', e => {
  e.waitUntil(Promise.all([
    caches.open(APP).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))),
    caches.open(LIBS).then(async c => {
      for (const url of QR_LIBS) {
        try {
          const response = await fetch(new Request(url, { mode: 'cors', cache: 'reload' }));
          if (!response.ok) throw new Error(`QR library returned ${response.status}`);
          await c.put(url, response);
        } catch (error) {
          console.warn('Could not precache optional LAN QR support.', error);
        }
      }
    })
  ]));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== APP && k !== LIBS).map(k => caches.delete(k))))
      .then(() => clients.claim())
  );
});

self.addEventListener('message', e => {
  if (e.data === 'skip') self.skipWaiting();
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || (url.protocol !== 'http:' && url.protocol !== 'https:') || url.search.includes('fresh')) return;
  const own = url.origin === location.origin;
  e.respondWith(
    caches.match(e.request, { cacheName: own ? APP : LIBS }).then(hit => {
      if (hit) return hit;
      return fetch(e.request).then(res => {
        if (!own && (res.ok || res.type === 'opaque')) {
          const copy = res.clone();
          e.waitUntil(caches.open(LIBS).then(c => c.put(e.request, copy)));
        }
        return res;
      }).catch(err => {
        if (own && e.request.mode === 'navigate') {
          return caches.match('./', { cacheName: APP }).then(fallback => {
            if (fallback) return fallback;
            throw err;
          });
        }
        throw err;
      });
    })
  );
});
