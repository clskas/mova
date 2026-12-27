"use client";

import { useEffect, useState } from "react";
import { authHeaders } from "@/lib/auth";

/**
 * Gateway origin only — strip accidental trailing `/api` (same as admin/src/lib/api.ts).
 * Clients append `/api/uploads/...`; a base ending in `/api` produced `/api/api/...` 404s.
 */
const API_BASE = (process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:3000")
  .trim()
  .replace(/\/+$/, "")
  .replace(/\/api$/i, "");

/** Rewrites relative and internal `/api/uploads/...` URLs to the public gateway. */
export function resolveMediaUrl(url?: string | null): string | null {
  if (!url) return null;
  const trimmed = url.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("data:") || trimmed.startsWith("blob:")) return trimmed;

  const toGateway = (pathname: string, search = "") => {
    let path = pathname.startsWith("/") ? pathname : `/${pathname}`;
    // Collapse accidental `/api/api/...` from stored absolute URLs.
    path = path.replace(/^\/api\/api\//i, "/api/");
    if (path.startsWith("/uploads/")) path = `/api${path}`;
    if (!path.startsWith("/api/") && !path.includes("/")) {
      path = `/api/uploads/vehicles/${path.replace(/^\//, "")}`;
    }
    return `${API_BASE}${path}${search}`;
  };

  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) {
    try {
      const parsed = new URL(trimmed);
      if (
        parsed.pathname.startsWith("/api/uploads") ||
        parsed.pathname.startsWith("/api/api/uploads") ||
        parsed.pathname.startsWith("/uploads/")
      ) {
        return toGateway(parsed.pathname, parsed.search);
      }
    } catch {
      return trimmed;
    }
    return trimmed;
  }
  return toGateway(trimmed);
}

export function AuthenticatedMedia({
  url,
  alt,
  className,
  fallback,
  zoomable = false,
}: {
  url?: string | null;
  alt: string;
  className?: string;
  fallback?: string;
  /** Clic : la photo s'ouvre en grand (reçus, photos du chat), pour lire les écrits. */
  zoomable?: boolean;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [zoomed, setZoomed] = useState(false);
  const [failed, setFailed] = useState(false);
  const [isPdf, setIsPdf] = useState(false);

  useEffect(() => {
    const full = resolveMediaUrl(url);
    setSrc(null);
    setFailed(!full);
    setIsPdf(false);
    if (!full) return;
    if (full.startsWith("data:") || full.startsWith("blob:")) {
      setSrc(full);
      return;
    }
    let objectUrl: string | null = null;
    let cancelled = false;
    fetch(full, { headers: authHeaders() })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status));
        const ct = res.headers.get("content-type") ?? "";
        const blob = await res.blob();
        return { blob, ct };
      })
      .then(({ blob, ct }) => {
        if (cancelled) return;
        const pdf =
          ct.includes("pdf") ||
          blob.type.includes("pdf") ||
          (url ?? "").toLowerCase().endsWith(".pdf");
        objectUrl = URL.createObjectURL(blob);
        setIsPdf(pdf);
        setSrc(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [url]);

  if (!url || failed) {
    return (
      <p className="text-xs text-gray-500">
        {fallback ?? "Photo non fournie."}
      </p>
    );
  }

  if (!src) {
    return <div className={`${className ?? ""} bg-gray-100 animate-pulse rounded-lg border`} aria-hidden />;
  }

  if (isPdf) {
    return (
      <div className="space-y-2">
        <iframe title={alt} src={src} className={`${className ?? ""} min-h-[420px] w-full rounded-lg border`} />
        <a href={src} target="_blank" rel="noreferrer" className="text-sm text-[#6C63FF] underline">
          Ouvrir le PDF
        </a>
      </div>
    );
  }

  if (!zoomable) {
    return (
      // eslint-disable-next-line @next/next/no-img-element
      <img src={src} alt={alt} className={className} onError={() => setFailed(true)} />
    );
  }

  return (
    <>
      <button type="button" onClick={() => setZoomed(true)} className="block cursor-zoom-in" title="Agrandir">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={src} alt={alt} className={className} onError={() => setFailed(true)} />
      </button>
      {zoomed ? <PhotoLightbox src={src} alt={alt} onClose={() => setZoomed(false)} /> : null}
    </>
  );
}

/** Photo en plein écran : clic pour zoomer davantage, Échap ou ✕ pour fermer. */
function PhotoLightbox({ src, alt, onClose }: { src: string; alt: string; onClose: () => void }) {
  const [big, setBig] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      // La photo peut être ouverte depuis une fiche : Échap ne ferme que la photo.
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-[100] !m-0 flex flex-col bg-black/90" role="dialog" aria-modal="true" aria-label={alt}>
      <div className="flex items-center justify-end gap-4 p-3 text-sm text-white">
        <span className="mr-auto text-white/70">{big ? "Cliquez pour réduire" : "Cliquez sur la photo pour zoomer"}</span>
        <a href={src} target="_blank" rel="noreferrer" className="underline">
          Ouvrir dans un onglet
        </a>
        <button type="button" onClick={onClose} className="rounded-full bg-white/10 px-3 py-1 text-lg" aria-label="Fermer">
          ✕
        </button>
      </div>
      <div className="flex-1 overflow-auto" onClick={(e) => e.target === e.currentTarget && onClose()}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={src}
          alt={alt}
          onClick={() => setBig((b) => !b)}
          className={
            big
              ? "mx-auto max-w-none w-[200%] sm:w-auto sm:max-w-none cursor-zoom-out"
              : "mx-auto max-h-[calc(100dvh-4rem)] max-w-full object-contain cursor-zoom-in"
          }
        />
      </div>
    </div>
  );
}
