/* BUILD_ID: __MOVA_BUILD_ID__ */
const CACHE = "mova-admin-v10";
const SHELL = ["/manifest.webmanifest", "/icon-192.png", "/icon-512.png", "/apple-touch-icon.png"];

function isVersionRequest(url) {
  return url.pathname === "/version.json" || url.pathname === "/api/version";
}

self.addEventListener("install", (event) => {
  // Do NOT skipWaiting here — wait for the user to tap « Actualiser »
  // so the update banner stays visible until they choose to reload.
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await cache.addAll(SHELL).catch(() => undefined);
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)));
    })(),
  );
  self.clients.claim();
});

self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING" || event.data?.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});

/* Enka agents: new paid order, transfer or client message, page closed included. */
self.addEventListener("push", (event) => {
  let p = { title: "SENGA Admin", body: "Nouvelle activité", url: "/courant-enka", tag: "senga-admin" };
  try {
    p = { ...p, ...(event.data?.json() ?? {}) };
  } catch {
    /* keep the default text */
  }
  event.waitUntil(
    self.registration.showNotification(p.title, {
      body: p.body,
      tag: p.tag,
      renotify: true,
      requireInteraction: true,
      vibrate: [400, 150, 400, 150, 400],
      icon: "/icon-192.png",
      badge: "/icon-192.png",
      data: { url: p.url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = new URL(event.notification.data?.url ?? "/", self.location.origin);
  if (url.origin !== self.location.origin) return;
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (clients) => {
      const open = clients.find((c) => new URL(c.url).pathname === url.pathname) ?? clients[0];
      if (!open) return self.clients.openWindow(url.href);
      await open.focus().catch(() => undefined);
      if (new URL(open.url).pathname !== url.pathname) await open.navigate(url.href).catch(() => undefined);
    }),
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (event.request.mode === "navigate" || isVersionRequest(url) || url.pathname.startsWith("/api/") || url.pathname.startsWith("/_next/")) {
    return;
  }

  event.respondWith(
    fetch(event.request)
      .then((res) => {
        if (res.ok && (url.pathname.startsWith("/icon") || url.pathname.endsWith(".webmanifest") || SHELL.includes(url.pathname))) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put(event.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(event.request)),
  );
});
