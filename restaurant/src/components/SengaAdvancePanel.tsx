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
  partnerStatus?: "PENDING" | "CONFIRMED" | "DISPUTED" | null;
  partnerResponseNote?: string | null;
  createdAt: string;
};

type PendingDeposit = {
  id: string;
  amountCdf: number;
  method?: string | null;
  note?: string | null;
  partnerStatus: "PENDING" | "DISPUTED";
  partnerResponseNote?: string | null;
  createdAt: string;
};

type AdvanceData = {
  account: { enabled: boolean; balanceCdf: number; low: boolean; owedToPartnerCdf: number } | null;
  month: { key: string; inCdf: number; outCdf: number; openingCdf: number; closingCdf: number } | null;
  entries: AdvanceEntry[];
  pendingDeposits?: PendingDeposit[];
};

const STATUS_LABEL: Record<"PENDING" | "CONFIRMED" | "DISPUTED", string> = {
  PENDING: "À confirmer",
  CONFIRMED: "Reçu confirmé",
  DISPUTED: "Contesté",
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

      {(data.pendingDeposits ?? []).length > 0 && (
        <div className="rounded-xl border border-amber-300 bg-amber-50 p-4 space-y-3 print:hidden">
          <p className="text-sm font-semibold text-amber-900">Dépôts SENGA à confirmer</p>
          <p className="text-xs text-amber-900">
            Vérifiez que vous avez bien reçu cet argent, puis touchez « J’ai reçu ». Si le montant n’est pas le bon, touchez
            « Contester » et expliquez.
          </p>
          {data.pendingDeposits!.map((d) => (
            <PendingDepositRow key={d.id} deposit={d} onDone={load} />
          ))}
        </div>
      )}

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
                {e.kind === "DEPOSIT" && e.partnerStatus ? (
                  <p
                    className={`text-xs mt-0.5 ${
                      e.partnerStatus === "CONFIRMED"
                        ? "text-green-700"
                        : e.partnerStatus === "DISPUTED"
                          ? "text-red-700"
                          : "text-amber-700"
                    }`}
                  >
                    {STATUS_LABEL[e.partnerStatus]}
                    {e.partnerStatus === "DISPUTED" && e.partnerResponseNote ? ` : ${e.partnerResponseNote}` : ""}
                  </p>
                ) : null}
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

function PendingDepositRow({ deposit, onDone }: { deposit: PendingDeposit; onDone: () => Promise<void> }) {
  const [disputing, setDisputing] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const send = async (action: "CONFIRM" | "DISPUTE") => {
    if (action === "DISPUTE" && note.trim().length < 3) {
      setError("Expliquez le problème (ex. « j’ai reçu 400 000 FC, pas 500 000 »).");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await apiFetch(`/api/restaurant/advance/entries/${deposit.id}/respond`, {
        method: "POST",
        body: JSON.stringify({ action, note: action === "DISPUTE" ? note.trim() : undefined }),
      });
      setDisputing(false);
      await onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Envoi impossible, réessayez.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="rounded-lg bg-white border border-amber-200 p-3 space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <p className="text-sm font-semibold text-[#1A1A2E]">+{formatCdf(deposit.amountCdf)}</p>
        <p className="text-xs text-gray-500">{new Date(deposit.createdAt).toLocaleString("fr-CD")}</p>
      </div>
      {deposit.note ? <p className="text-xs text-gray-600">{deposit.note}</p> : null}
      {deposit.partnerStatus === "DISPUTED" ? (
        <p className="text-xs text-red-700">
          Vous avez contesté ce dépôt{deposit.partnerResponseNote ? ` : ${deposit.partnerResponseNote}` : ""}. SENGA va vous
          contacter. Si tout est réglé, touchez « J’ai reçu ».
        </p>
      ) : null}
      {disputing ? (
        <div className="space-y-2">
          <textarea
            value={note}
            onChange={(e) => setNote(e.target.value)}
            maxLength={300}
            rows={2}
            placeholder="Quel est le problème ?"
            className="w-full rounded-lg border px-3 py-2 text-sm"
          />
          <div className="flex gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={() => void send("DISPUTE")}
              className="min-h-11 px-4 rounded-xl bg-red-600 text-white text-sm disabled:opacity-60"
            >
              Envoyer la contestation
            </button>
            <button type="button" disabled={busy} onClick={() => setDisputing(false)} className="min-h-11 px-4 rounded-xl border text-sm">
              Annuler
            </button>
          </div>
        </div>
      ) : (
        <div className="flex gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => void send("CONFIRM")}
            className="min-h-11 px-4 rounded-xl bg-green-600 text-white text-sm font-medium disabled:opacity-60"
          >
            {busy ? "Envoi…" : "J’ai reçu"}
          </button>
          {deposit.partnerStatus !== "DISPUTED" ? (
            <button type="button" disabled={busy} onClick={() => setDisputing(true)} className="min-h-11 px-4 rounded-xl border text-sm">
              Contester
            </button>
          ) : null}
        </div>
      )}
      {error ? <p className="text-xs text-red-600">{error}</p> : null}
    </div>
  );
}
