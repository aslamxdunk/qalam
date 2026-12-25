// sw.js — makes Qalam open and run with no internet.
// Every file the app needs is stored on the device at install time.
// When you publish changes, bump VERSION so devices pick up the new files.

const VERSION = 'qalam-v1.0.0';
// On your own computer (localhost) files are fetched fresh first, so edits show at once.
const DEV = ['localhost', '127.0.0.1'].includes(self.location.hostname);
const ASSETS = [
  './',
  'index.html',
  'styles.css',
  'app.js',
  'screenplay.js',
  'db.js',
  'pdf.js',
  'fdx.js',
  'sync.js',
  'manifest.json',
  'fonts/CourierPrime-Regular.ttf',
  'fonts/CourierPrime-Bold.ttf',
  'fonts/CourierPrime-Italic.ttf',
  'fonts/CourierPrime-BoldItalic.ttf',
  'fonts/NotoNaskhArabic-Regular.ttf',
  'vendor/jspdf.umd.min.js',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon-maskable-512.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(VERSION).then((cache) =>
      // cache: 'reload' skips the browser's HTTP cache so we store fresh copies.
      cache.addAll(ASSETS.map((url) => new Request(url, { cache: 'reload' }))),
    ).then(() => DEV && self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('qalam-') && k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // e.g. GitHub sync goes straight to the network

  if (DEV) {
    event.respondWith(
      fetch(req, { cache: 'no-store' })
        .then((res) => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(VERSION).then((c) => c.put(req.mode === 'navigate' ? 'index.html' : req, copy));
          }
          return res;
        })
        .catch(() => caches.match(req.mode === 'navigate' ? 'index.html' : req, { ignoreSearch: true })),
    );
    return;
  }

  // Opening the app: always answer from the device.
  if (req.mode === 'navigate') {
    event.respondWith(
      caches.match('index.html', { cacheName: VERSION }).then((hit) => hit || fetch(req)).catch(() => caches.match('index.html')),
    );
    return;
  }

  // Everything else: device first, network as a fallback (and keep a copy).
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => {
      if (hit) return hit;
      return fetch(req).then((res) => {
        if (res.ok && res.type === 'basic') {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put(req, copy));
        }
        return res;
      });
    }),
  );
});
