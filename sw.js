// sw.js: makes Frameweave work offline. It only ever caches the app's own files.
// Bump VERSION whenever any app file changes, so phones pick up the new version.
'use strict';
const VERSION = 'fw-v53';
const FILES = [
  './',
  'index.html',
  'sound.html',
  'app.css',
  'app.js',
  'sound.js',
  'mp4info.js',
  'fonts/fonts.css',
  'fonts/cormorant-garamond-normal-latin.woff2',
  'fonts/cormorant-garamond-normal-latin-ext.woff2',
  'fonts/cormorant-garamond-italic-latin.woff2',
  'fonts/cormorant-garamond-italic-latin-ext.woff2',
  'fonts/bodoni-moda-italic-latin.woff2',
  'fonts/bodoni-moda-italic-latin-ext.woff2',
  'fonts/cinzel-normal-latin.woff2',
  'fonts/cinzel-normal-latin-ext.woff2',
  'zip.js',
  'keep.js',
  'manifest.webmanifest',
  'icons/icon-180.png',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/icon.svg',
  'icons/favicon.svg',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION && k !== 'transformers-cache').map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Cache first: the app loads from the device even with no network at all.
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // never touch anything else
  // The listening library files are never cached here: fresh each session
  if (url.pathname.includes('/vendor/') || url.pathname.endsWith('asr.worker.js')) return;
  e.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => {
      if (hit) return hit;
      if (req.mode === 'navigate') return caches.match('index.html').then((r) => r || fetch(req));
      return fetch(req);
    })
  );
});
