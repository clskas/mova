"use client";

import { useEffect } from "react";

/** L'ancienne app web passager s'installait comme PWA : on retire son service worker et ses caches. */
export function RetireOldPwa() {
  useEffect(() => {
    if (!("serviceWorker" in navigator)) return;
    void navigator.serviceWorker.getRegistrations().then((regs) => regs.forEach((r) => void r.unregister()));
    if ("caches" in window) void caches.keys().then((keys) => keys.forEach((k) => void caches.delete(k)));
  }, []);
  return null;
}
