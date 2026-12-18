"use client";

import { useEffect, useState } from "react";
import { fetchHubAdminSummary, type HubAdminSummary } from "@/lib/api";

const usd = (n: number) => `${n.toLocaleString("fr-FR", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} $`;

/** Dollars reçus et retirés par SENGA via le hub, toutes dates (paiements terminés). */
export function usdTotals(summary: HubAdminSummary | null) {
  let received = 0;
  let withdrawn = 0;
  let count = 0;
  for (const r of summary?.byApp ?? []) {
    if (r.currency !== "USD" || r.status !== "COMPLETED") continue;
    if (r.kind === "PAYOUT") withdrawn += r.amount;
    else {
      received += r.amount;
      count += r.count;
    }
  }
  const round = (n: number) => Math.round(n * 100) / 100;
  return { received: round(received), withdrawn: round(withdrawn), left: round(received - withdrawn), count };
}

/**
 * Super admin : les dollars payés par les clients (courant Enka en $) dorment sur le solde USD
 * SerdiPay, hors trésorerie SENGA en FC. Calcul SENGA, pas le solde lu chez SerdiPay.
 */
export function UsdReceivedCard() {
  const [summary, setSummary] = useState<HubAdminSummary | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchHubAdminSummary({ app: "senga", currency: "USD" })
      .then(setSummary)
      .catch((e: unknown) => setError(e instanceof Error ? e.message : "Chargement impossible."));
  }, []);

  const t = usdTotals(summary);
  return (
    <div className="space-y-3" data-testid="usd-received-card">
      <div>
        <h2 className="font-semibold">Dollars reçus</h2>
        <p className="text-sm text-gray-500">
          Payés en $ par les clients (par exemple le courant Enka), sur le solde USD SerdiPay. Ils ne sont pas dans la
          trésorerie en FC ci-dessus.
        </p>
      </div>
      {error ? (
        <p className="text-sm text-red-600">{error}</p>
      ) : !summary ? (
        <p className="text-sm text-gray-500">Chargement…</p>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
            <div className="rounded-xl bg-gray-50 p-3">
              <div className="text-xs text-gray-500">Reçus ({t.count} paiement{t.count > 1 ? "s" : ""})</div>
              <div className="text-lg font-semibold">{usd(t.received)}</div>
            </div>
            <div className="rounded-xl bg-gray-50 p-3">
              <div className="text-xs text-gray-500">Retirés depuis SENGA</div>
              <div className="text-lg font-semibold">{usd(t.withdrawn)}</div>
            </div>
            <div className="rounded-xl bg-emerald-50 p-3">
              <div className="text-xs text-emerald-800">Reste (estimation)</div>
              <div className="text-lg font-semibold text-emerald-900">{usd(t.left)}</div>
            </div>
          </div>
          <p className="text-xs text-gray-500">
            Calcul SENGA à partir des paiements terminés. Les frais de retrait SerdiPay et les opérations faites
            directement chez SerdiPay ne sont pas comptés : le solde exact est dans votre espace SerdiPay.
          </p>
        </>
      )}
    </div>
  );
}
