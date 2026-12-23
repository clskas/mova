"use client";

import { useEffect, useState } from "react";
import { registerConfirmAsker, type ConfirmChallenge } from "@/lib/confirm-code";

type Pending = {
  challenge: ConfirmChallenge;
  error: string | null;
  resolve: (answer: string | null) => void;
};

/** One window for the whole admin: any action that needs a code opens it, then continues. */
export function ConfirmCodeHost() {
  const [queue, setQueue] = useState<Pending[]>([]);
  const [code, setCode] = useState("");
  const current = queue[0] ?? null;

  useEffect(() => {
    registerConfirmAsker(
      (challenge, error) =>
        new Promise((resolve) => setQueue((q) => [...q, { challenge, error, resolve }])),
    );
    return () => registerConfirmAsker(null);
  }, []);

  useEffect(() => {
    setCode(current?.challenge.mockCode ?? "");
  }, [current]);

  if (!current) return null;
  const { challenge, error } = current;
  const ready = /^\d{6}$/.test(code);

  function answer(value: string | null) {
    current?.resolve(value);
    setQueue((q) => q.slice(1));
  }

  return (
    <div className="fixed inset-0 z-[10060] bg-black/50 flex items-center justify-center p-4">
      <form
        role="dialog"
        aria-modal="true"
        aria-labelledby="confirm-code-title"
        className="w-full max-w-sm rounded-2xl bg-white p-6 shadow-xl space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (ready) answer(code);
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") answer(null);
        }}
      >
        <h2 id="confirm-code-title" className="text-lg font-semibold text-mova-midnight">
          Confirmer l&apos;opération
        </h2>
        {challenge.label && <p className="rounded-xl bg-gray-50 px-3 py-2 text-sm font-medium">{challenge.label}</p>}
        <label className="block text-sm">
          <span className="text-gray-700">
            Code reçu {challenge.otpChannel === "sms" ? "par SMS au" : "par e-mail à"} {challenge.destinationMasked}
          </span>
          <input
            autoFocus
            data-testid="confirm-code"
            className="mt-2 w-full rounded-xl border border-gray-200 px-4 py-3 text-center text-lg tracking-widest outline-none focus:border-mova-violet focus:ring-2 focus:ring-mova-violet/20"
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
            inputMode="numeric"
            autoComplete="one-time-code"
          />
        </label>
        {error && <p className="text-sm text-red-700">{error}</p>}
        <p className="text-xs text-gray-500">
          Si vous n&apos;avez pas demandé cette opération, annulez et changez votre PIN.
        </p>
        <div className="flex gap-2">
          <button type="button" className="flex-1 rounded-xl border py-2.5 text-sm" onClick={() => answer(null)}>
            Annuler
          </button>
          <button type="submit" disabled={!ready} className="mova-btn-primary flex-1">
            Confirmer
          </button>
        </div>
        {challenge.canEmail && (
          <button type="button" className="w-full text-sm text-gray-500 underline" onClick={() => answer("email")}>
            Pas de SMS ? Recevoir le code par e-mail
          </button>
        )}
      </form>
    </div>
  );
}
