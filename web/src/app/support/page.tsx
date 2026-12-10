import type { Metadata } from "next";
import Link from "next/link";
import { LiveContacts } from "@/components/LiveContacts";
import { loadContacts } from "@/lib/public-api";

export const metadata: Metadata = {
  title: "Support — SENGA",
  description:
    "Aide et support SENGA : contacter l'équipe, questions fréquentes, suppression de compte. Support and contact for the SENGA apps.",
  robots: { index: true, follow: true },
};

const FAQ: { q: string; a: string }[] = [
  {
    q: "Je ne reçois pas le code SMS",
    a: "Vérifiez le numéro (+243…), attendez une minute puis touchez « Renvoyer le code ». Si vous avez déjà un PIN, utilisez « J'ai déjà un compte » et entrez votre PIN.",
  },
  {
    q: "J'ai oublié mon code PIN",
    a: "Sur l'écran du PIN, touchez « PIN oublié » : un code SMS vous permet d'en choisir un nouveau.",
  },
  {
    q: "Un paiement Mobile Money a échoué",
    a: "Vérifiez votre solde et réessayez. Si votre compte a été débité sans confirmation dans SENGA, contactez-nous avec la référence de la transaction.",
  },
  {
    q: "Comment supprimer mon compte ?",
    a: "Dans l'application : ouvrez votre profil (Compte et connexion) et touchez « Supprimer mon compte » en bas de l'écran.",
  },
];

export default async function SupportPage() {
  const contacts = await loadContacts();
  return (
    <main className="mx-auto max-w-3xl px-4 py-10 sm:px-6">
      <p className="mb-6 text-sm text-[var(--mova-violet)]">
        <Link href="/" className="hover:underline">
          ← SENGA
        </Link>
        {" · "}
        <Link href="/privacy" className="hover:underline">
          Confidentialité
        </Link>
        {" · "}
        <Link href="/cgu" className="hover:underline">
          CGU
        </Link>
        {" · "}
        <Link href="/account-deletion" className="hover:underline">
          Suppression de compte
        </Link>
      </p>

      <article className="space-y-8 text-[15px] leading-relaxed text-[var(--foreground)]">
        <header className="space-y-2 border-b border-black/10 pb-6">
          <h1 className="text-2xl font-semibold tracking-tight sm:text-3xl">Support SENGA</h1>
          <p className="text-black/70">
            Une question sur une course, une livraison, un paiement ou votre compte ? Notre équipe
            vous répond.
          </p>
          <p className="text-sm text-black/60">
            SENGA support — questions about rides, deliveries, payments or your account (SENGA
            and SENGA Driver apps, DR Congo).
          </p>
        </header>

        <section className="space-y-4" aria-labelledby="contact">
          <h2 id="contact" className="text-xl font-semibold">
            Nous contacter · Contact us
          </h2>
          <LiveContacts initial={contacts} />
          <p className="text-sm text-black/60">
            Dans l&apos;application : <strong>Aide → Contacter le support</strong>. In the app:{" "}
            <strong>Help → Contact support</strong>.
          </p>
        </section>

        <section className="space-y-4" aria-labelledby="faq">
          <h2 id="faq" className="text-xl font-semibold">
            Questions fréquentes
          </h2>
          <dl className="space-y-4">
            {FAQ.map((f) => (
              <div key={f.q}>
                <dt className="font-medium">{f.q}</dt>
                <dd className="text-black/75">{f.a}</dd>
              </div>
            ))}
          </dl>
        </section>
      </article>
    </main>
  );
}
