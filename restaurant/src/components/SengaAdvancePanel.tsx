"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch, formatCdf } from "@/lib/api";

type AdvanceEntry = {
  id: string;
  kind: "DEPOSIT" | "PURCHASE" | "ADJUSTMENT" | "WITHDRAWAL";
  amountCdf: number;
  balanceAfterCdf: number;
  deliveryId?: string | null;
  note?: string | null;
  createdAt: string;
};

type AdvanceData = {
  account: { enabled: boolean; balanceCdf: number; low: boolean; owedToPartnerCdf: number } | null;
  month: { key: string; inCdf: number; outCdf: number; openingCdf: number; closingCdf: number } | null;
  entries: AdvanceEntry[];
};

const KIND_LABEL: Record<AdvanceEntry["kind"], string> = {
  DEPOSIT: "Dépôt SENGA",
  PURCHASE: "Commande payée par l’avance",
  ADJUSTMENT: "Correction",
  WITHDRAWAL: "Argent repris par SENGA",
};

function currentMonth() {
  // Mois de Kinshasa (UTC+1).
  const d = new Date(Date.now() + 3_600_000);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/**
 * Avance déposée par SENGA chez ce partenaire : le même solde que celui que voit SENGA.
 * N'apparaît que si SENGA a ouvert une avance chez ce partenaire.
 */
export function SengaAdvancePanel() {
  const [data, setData] = useState<AdvanceData | null>(null);
  const [month, setMonth] = useState(currentMonth());
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setError(null);
      setData(await apiFetch<AdvanceData>(`/api/restaurant/advance?month=${month}`));
    } catch {
      setError("Impossible de charger l’avance SENGA.");
    }
  }, [month]);

  useEffect(() => {
    load();
  }, [load]);

  if (error) return <p className="text-sm text-red-600">{error}</p>;
  if (!data?.account) return null;
  const { account } = data;

  return (
    <section id="avance-senga" className="rounded-2xl border border-indigo-200 bg-indigo-50/60 p-5 sm:p-6 space-y-4 print:border-0">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className="text-sm text-indigo-900">Avance SENGA chez vous</p>
          <p className={`text-2xl sm:text-3xl font-bold mt-1 ${account.balanceCdf < 0 ? "text-red-700" : "text-indigo-950"}`}>
            {formatCdf(account.balanceCdf)}
          </p>
          <p className="text-xs text-indigo-800 mt-2 max-w-xl">
            Argent déposé par SENGA pour payer les produits de ses commandes. Chaque commande livrée est déduite de ce
            solde : elle n’est pas versée sur votre wallet.
          </p>
          {account.owedToPartnerCdf > 0 && (
            <p className="text-sm text-red-700 mt-2">SENGA vous doit {formatCdf(account.owedToPartnerCdf)} (avance dépassée).</p>
          )}
          {!account.enabled && <p className="text-sm text-gray-600 mt-2">Avance arrêtée : les nouvelles commandes vous sont payées normalement.</p>}
        </div>
        <div className="flex items-center gap-2 print:hidden">
          <input
            type="month"
            value={month}
            onChange={(e) => e.target.value && setMonth(e.target.value)}
            className="rounded-lg border border-indigo-200 bg-white px-3 py-2 text-sm"
            aria-label="Mois du relevé"
          />
          <button type="button" onClick={() => window.print()} className="min-h-11 px-4 rounded-xl border border-indigo-300 bg-white text-sm">
            Imprimer le relevé
          </button>
        </div>
      </div>

      {data.month && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-sm">
          <Stat label="Solde début du mois" value={formatCdf(data.month.openingCdf)} />
          <Stat label="Dépôts" value={`+${formatCdf(data.month.inCdf)}`} />
          <Stat label="Commandes et retraits" value={`−${formatCdf(data.month.outCdf)}`} />
          <Stat label="Solde fin du mois" value={formatCdf(data.month.closingCdf)} />
        </div>
      )}

      {data.entries.length === 0 ? (
        <p className="text-sm text-gray-500">Aucun mouvement ce mois-ci.</p>
      ) : (
        <ul className="divide-y divide-indigo-100 rounded-xl border border-indigo-100 bg-white overflow-hidden">
          {data.entries.map((e) => (
            <li key={e.id} className="px-4 py-3 flex items-center justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm font-medium text-[#1A1A2E]">{KIND_LABEL[e.kind] ?? e.kind}</p>
                <p className="text-xs text-gray-500 truncate">
                  {new Date(e.createdAt).toLocaleString("fr-CD")}
                  {e.note ? ` · ${e.note}` : ""}
                </p>
              </div>
              <div className="text-right shrink-0">
                <p className={`text-sm font-semibold ${e.amountCdf >= 0 ? "text-green-700" : "text-gray-900"}`}>
                  {e.amountCdf >= 0 ? "+" : "−"}
                  {formatCdf(Math.abs(e.amountCdf))}
                </p>
                <p className="text-xs text-gray-500">Solde {formatCdf(e.balanceAfterCdf)}</p>
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-white border border-indigo-100 p-3">
      <p className="text-xs text-gray-500">{label}</p>
      <p className="font-semibold text-[#1A1A2E] mt-0.5">{value}</p>
    </div>
  );
}
