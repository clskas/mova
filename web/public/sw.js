/* BUILD_ID: dev-1796914094596 */
/* Ancienne app web passager retirée : ce service worker se désinstalle et vide ses caches. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
      await self.registration.unregister();
      const clients = await self.clients.matchAll({ type: "window" });
      clients.forEach((c) => c.navigate(c.url).catch(() => undefined));
    })(),
  );
});
