/* Lets the Workouts page open with no signal. It only controls /workouts/.
   CHANGE THIS VERSION whenever index.html, app.js, icon.png or ../style.css changes;
   otherwise phones keep using the old copy. It never touches saved workouts. */
var VERSION = 'workouts-4';
var FILES = ['./', 'app.js', 'icon.png', '../style.css'];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(VERSION).then(function (c) {
    return c.addAll(FILES.map(function (f) { return new Request(f, { cache: 'reload' }); }));
  }).then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf('workouts-') === 0 && k !== VERSION; }).map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});
self.addEventListener('fetch', function (e) {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return;
  // Every page address under /workouts/ is the same page.
  var want = e.request.mode === 'navigate' ? './' : e.request;
  e.respondWith(caches.open(VERSION).then(function (c) { return c.match(want, { ignoreSearch: true }); })
    .then(function (hit) { return hit || fetch(e.request); }));
});
