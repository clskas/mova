"use client";

import { useEffect, useState } from "react";
import { loadContacts, type Contact } from "@/lib/public-api";

function whatsapp(phone: string): string {
  return `https://wa.me/${phone.replace(/[^\d]/g, "")}`;
}

/** Contacts figés au build, puis rafraîchis depuis l'API (site statique). */
export function LiveContacts({ initial }: { initial: Contact[] }) {
  const [contacts, setContacts] = useState<Contact[]>(initial);

  useEffect(() => {
    let alive = true;
    void loadContacts().then((fresh) => {
      if (alive && fresh.length > 0) setContacts(fresh);
    });
    return () => {
      alive = false;
    };
  }, []);

  if (contacts.length === 0) {
    return (
      <p>
        Dans l&apos;application SENGA, ouvrez <strong>Aide → Contacter le support</strong> pour joindre
        l&apos;équipe par téléphone, WhatsApp ou e-mail.
      </p>
    );
  }
  return (
    <ul className="grid gap-3 sm:grid-cols-2">
      {contacts.map((c) => (
        <li key={c.id} className="rounded-xl border border-black/10 p-4">
          <p className="font-medium">{c.name}</p>
          {(c.title || c.department) && (
            <p className="text-sm text-black/60">{[c.title, c.department].filter(Boolean).join(" · ")}</p>
          )}
          <div className="mt-2 space-y-1 text-sm">
            {c.phone && (
              <p>
                <a className="text-[var(--mova-violet)] underline" href={`tel:${c.phone}`}>
                  {c.phone}
                </a>
                {" · "}
                <a className="text-[var(--mova-violet)] underline" href={whatsapp(c.phone)}>
                  WhatsApp
                </a>
              </p>
            )}
            {c.email && (
              <p>
                <a className="text-[var(--mova-violet)] underline" href={`mailto:${c.email}`}>
                  {c.email}
                </a>
              </p>
            )}
          </div>
        </li>
      ))}
    </ul>
  );
}
