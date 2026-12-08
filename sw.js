// App-shell cache so the app opens offline. Rate APIs are never cached here
// (the app keeps the last known rates itself and shows how old they are).
const CACHE = "vef-shell-v14";
const SHELL = [
  "./", "index.html", "styles.css", "theme.css?v=20261208-escritorio", "manifest.webmanifest",
  "app.js?v=20261208-escritorio-sesion",
  "icons/icon.svg", "icons/icon-192.png", "icons/icon-512.png", "icons/apple-touch-icon.png",
];

self.addEventListener("install", (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener("activate", (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== "GET" || url.origin !== location.origin) return;
  // network-first so updates arrive, cache fallback for offline
  e.respondWith(
    fetch(e.request, { cache: "no-cache" }) // always revalidate with the server, never serve a stale HTTP-cached copy
      .then((res) => {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(e.request, copy));
        return res;
      })
      .catch(() => caches.match(e.request).then((r) => r || caches.match("index.html")))
  );
});
