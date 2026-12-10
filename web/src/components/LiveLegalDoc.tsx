"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { loadPublishedDoc, type PublishedDoc } from "@/lib/public-api";

/**
 * Le site est statique : la page contient le texte publié au moment du build,
 * puis se met à jour depuis l'API si l'admin a publié une nouvelle version depuis.
 * Sans texte publié, on affiche le texte de secours (children).
 */
export function LiveLegalDoc({
  kind,
  initial,
  defaultTitle,
  other,
  children,
}: {
  kind: "privacy" | "cgu";
  initial: PublishedDoc | null;
  defaultTitle: string;
  other: { href: string; label: string };
  children: React.ReactNode;
}) {
  const [doc, setDoc] = useState<PublishedDoc | null>(initial);

  useEffect(() => {
    let alive = true;
    void loadPublishedDoc(kind).then((fresh) => {
      if (alive && fresh?.body?.trim()) setDoc(fresh);
    });
    return () => {
      alive = false;
    };
  }, [kind]);

  if (!doc?.body?.trim()) return <>{children}</>;
  return (
    <main className="mx-auto max-w-3xl px-4 py-10 sm:px-6">
      <p className="mb-6 text-sm text-[var(--mova-violet)]">
        <Link href="/" className="hover:underline">
          ← SENGA
        </Link>
        {" · "}
        <Link href={other.href} className="hover:underline">
          {other.label}
        </Link>
      </p>
      <article className="space-y-6 text-[15px] leading-relaxed text-[var(--foreground)]">
        <header className="space-y-2 border-b border-black/10 pb-6">
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">{doc.title ?? defaultTitle}</h1>
          {doc.version && (
            <p>
              <strong>Version :</strong> {doc.version}
            </p>
          )}
        </header>
        {doc.format === "html" ? (
          <div dangerouslySetInnerHTML={{ __html: doc.body }} />
        ) : (
          <div className="whitespace-pre-wrap">{doc.body}</div>
        )}
      </article>
    </main>
  );
}
