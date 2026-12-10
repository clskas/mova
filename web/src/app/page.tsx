"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { appStoreLink, normalizeReferralCode, playStoreLink } from "@/lib/store-links";

type Invite = { code: string | null; driver: boolean };

function StoreButtons({ driver, code }: { driver: boolean; code: string | null }) {
  return (
    <div className="flex flex-col gap-3 sm:flex-row">
      <a
        href={playStoreLink(driver, code)}
        className="flex-1 rounded-xl bg-[#1A1A2E] px-5 py-3 text-center font-semibold text-white hover:opacity-90"
      >
        Google Play
      </a>
      <a
        href={appStoreLink(driver)}
        className="flex-1 rounded-xl bg-[#1A1A2E] px-5 py-3 text-center font-semibold text-white hover:opacity-90"
      >
        App Store
      </a>
    </div>
  );
}

export default function Home() {
  const [invite, setInvite] = useState<Invite>({ code: null, driver: false });

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    setInvite({ code: normalizeReferralCode(params.get("ref")), driver: params.get("app") === "driver" });
  }, []);

  const passengerFirst = !invite.driver;
  const cards = [
    {
      driver: false,
      title: "SENGA — Passager",
      text: "Taxi, moto-taxi, livraison de colis et de repas, partout en RDC. Payez en cash ou par Mobile Money.",
    },
    {
      driver: true,
      title: "SENGA Driver — Chauffeur",
      text: "Recevez des courses près de vous, suivez vos gains et retirez-les par Mobile Money.",
    },
  ];
  const ordered = passengerFirst ? cards : [...cards].reverse();

  return (
    <main className="mx-auto flex min-h-[100dvh] max-w-3xl flex-col px-4 py-10 sm:px-6">
      <header className="mb-10 flex items-center gap-3">
        <img src="/icon-192.png" alt="" width={48} height={48} className="rounded-xl" />
        <div>
          <h1 className="text-2xl font-semibold tracking-tight">SENGA</h1>
          <p className="text-sm text-black/60">Mobilité en République démocratique du Congo</p>
        </div>
      </header>

      <section className="mb-8 space-y-3">
        <h2 className="text-3xl font-semibold tracking-tight sm:text-4xl">Téléchargez l’application SENGA</h2>
        <p className="text-black/70">SENGA s’utilise depuis l’application mobile, sur Android et iPhone.</p>
        {invite.code ? (
          <p className="rounded-xl bg-[#6c63ff1a] px-4 py-3 text-sm">
            Vous avez été invité avec le code <b>{invite.code}</b>. Installez l’application : sur Android, le code
            est appliqué automatiquement ; sur iPhone, saisissez-le à l’inscription.
          </p>
        ) : null}
      </section>

      <div className="grid gap-5 sm:grid-cols-2">
        {ordered.map((c) => (
          <section key={c.title} className="space-y-4 rounded-2xl border border-black/10 bg-white p-5 shadow-sm">
            <h3 className="text-lg font-semibold">{c.title}</h3>
            <p className="text-sm text-black/70">{c.text}</p>
            <StoreButtons driver={c.driver} code={c.driver === invite.driver ? invite.code : null} />
          </section>
        ))}
      </div>

      <footer className="mt-auto pt-12 text-sm text-black/60">
        <nav className="flex flex-wrap gap-x-4 gap-y-2">
          <Link href="/support" className="hover:underline">
            Support
          </Link>
          <Link href="/privacy" className="hover:underline">
            Confidentialité
          </Link>
          <Link href="/cgu" className="hover:underline">
            CGU
          </Link>
          <Link href="/account-deletion" className="hover:underline">
            Suppression de compte
          </Link>
        </nav>
        <p className="mt-3">© AfriSoft — SENGA</p>
      </footer>
    </main>
  );
}
