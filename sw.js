// Caches the app shell so the scanner opens offline after the first visit.
// The 83 MB classifier model and live NHTSA/CDN requests are never cached here.
const CACHE = "wainkit-shell-v3";
const SHELL = [
  "./",
  "index.html",
  "styles.css",
  "app.js",
  "vin.js",
  "sound.js",
  "classify.js",
  "manifest.webmanifest",
  "assets/icon.png",
  "assets/icon-192.png",
  "assets/icon-512.png",
];

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)));
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  // Only handle same-origin shell files; everything else goes straight to the network.
  if (url.origin !== self.location.origin) return;
  const base = new URL("./", self.location).pathname;
  const shellPaths = new Set(SHELL.map((p) => new URL(p, self.location).pathname));
  if (!shellPaths.has(url.pathname) && !(url.pathname === base)) return;
  // Network first so every visit gets the latest files; the cache is only the offline fallback.
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) caches.open(CACHE).then((c) => c.put(req, res.clone()));
        return res;
      })
      .catch(() => caches.match(req))
  );
});
