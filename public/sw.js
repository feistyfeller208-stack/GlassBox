const CACHE = "glassbox-v2";
const STATIC = ["/", "/index.html"];

self.addEventListener("install", e => {
  e.waitUntil(
    caches.open(CACHE).then(c => c.addAll(STATIC))
  );
  self.skipWaiting();
});

self.addEventListener("activate", e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k)))
    )
  );
  self.clients.claim();
});

self.addEventListener("fetch", e => {
  // Only cache GET requests — never cache Supabase API calls
  if (e.request.method !== "GET") return;
  if (e.request.url.includes("supabase.co")) return;

  e.respondWith(
    fetch(e.request)
      .then(res => {
        // Keep the offline page in step with the scripts it loads
        if (res.ok && e.request.mode === "navigate") {
          const page = res.clone();
          caches.open(CACHE).then(c => c.put("/", page));
        }
        // Cache successful responses for static assets
        if (res.ok && (e.request.url.includes(".js") || e.request.url.includes(".css") || e.request.url.includes(".html"))) {
          const clone = res.clone();
          caches.open(CACHE).then(c => c.put(e.request, clone));
        }
        return res;
      })
      .catch(() => caches.match(e.request))
  );
});
