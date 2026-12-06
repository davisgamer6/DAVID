// Mis gastos - service worker: makes the app open without a connection
const V = "misgastos-v1", FONTS = "misgastos-fonts";
const SHELL = ["./", "./index.html", "./manifest.webmanifest", "./icon-192.png", "./icon-512.png", "./apple-touch-icon.png"];
self.addEventListener("install", e => {
  e.waitUntil(caches.open(V).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener("activate", e => {
  e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== V && k !== FONTS).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
const timeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);
self.addEventListener("fetch", e => {
  const r = e.request;
  if (r.method !== "GET") return;
  const u = new URL(r.url);
  if (u.origin === location.origin) {
    if (r.mode === "navigate") {
      // Network first so updates arrive; the saved copy when there is no signal
      e.respondWith(timeout(fetch(r), 4000).then(res => {
        if (res.ok) { const cp = res.clone(); caches.open(V).then(c => c.put("./index.html", cp)); }
        return res;
      }).catch(() => caches.match("./index.html")));
      return;
    }
    e.respondWith(caches.match(r).then(m => m || fetch(r)));
    return;
  }
  if (u.hostname === "fonts.googleapis.com" || u.hostname === "fonts.gstatic.com") {
    e.respondWith(caches.open(FONTS).then(async c => {
      const m = await c.match(r);
      if (m) return m;
      const res = await fetch(r);
      c.put(r, res.clone());
      return res;
    }));
  }
});
