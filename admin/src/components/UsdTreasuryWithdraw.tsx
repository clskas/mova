"use client";

import { useState } from "react";
import { fetchSerdiPayUsdTestStatus, withdrawSerdiPayUsd, type UsdTestResult } from "@/lib/api";

const PROVIDERS = [
  { value: "MPESA", label: "M-Pesa" },
  { value: "AIRTEL_MONEY", label: "Airtel Money" },
  { value: "ORANGE_MONEY", label: "Orange Money" },
];

const STATUS_FR: Record<string, string> = {
  PENDING: "En attente",
  PROCESSING: "En cours",
  COMPLETED: "Réussi : les dollars sont envoyés",
  FAILED: "Échoué",
};

/** Plafond par opération (le serveur vérifie aussi). */
const MAX_USD = 5000;

/**
 * Super admin : vrai retrait des dollars du solde USD SerdiPay (paiements du courant Enka en $)
 * vers un numéro Mobile Money de la société. Aucun portefeuille SENGA ni la trésorerie en FC ne bougent.
 */
export function UsdTreasuryWithdraw() {
  const [provider, setProvider] = useState("MPESA");
  const [phone, setPhone] = useState("");
  const [amount, setAmount] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<UsdTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  const amountUsd = Math.round(Number(amount.replace(",", ".")) * 100) / 100;
  const providerLabel = PROVIDERS.find((p) => p.value === provider)?.label ?? provider;
  const amountLabel = Number.isFinite(amountUsd) ? `${amountUsd.toLocaleString("fr-FR", { maximumFractionDigits: 2 })} $` : "";

  function check(): boolean {
    setError(null);
    if (!Number.isFinite(amountUsd) || amountUsd < 1 || amountUsd > MAX_USD) {
      setError(`Montant entre 1 et ${MAX_USD.toLocaleString("fr-FR")} $ (centimes acceptés).`);
      return false;
    }
    if (!/^\d+([.,]\d{1,2})?$/.test(amount.trim())) {
      setError("Montant invalide : au plus 2 chiffres après la virgule.");
      return false;
    }
    if (!phone.trim()) {
      setError("Indiquez le numéro qui reçoit les dollars.");
      return false;
    }
    return true;
  }

  async function send() {
    if (!check()) return;
    setBusy(true);
    setResult(null);
    try {
      setResult(await withdrawSerdiPayUsd({ amountUsd, provider, phone: phone.trim() }));
      setConfirming(false);
      setAmount("");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Retrait impossible");
    } finally {
      setBusy(false);
    }
  }

  async function refresh() {
    if (!result?.reference) return;
    setBusy(true);
    setError(null);
    try {
      const next = await fetchSerdiPayUsdTestStatus(result.reference);
      setResult({ ...result, status: next.status, message: next.message });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Statut indisponible");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-3" data-testid="usd-treasury-withdraw">
      <div>
        <h2 className="font-semibold">Retirer des dollars (solde USD SerdiPay)</h2>
        <p className="text-sm text-gray-600 mt-1">
          Envoie de vrais dollars du solde USD SerdiPay (par exemple le courant Enka payé en $) vers un numéro Mobile
          Money de la société. Il faut assez de dollars <strong>chez cet opérateur</strong>, frais compris : un retrait
          vers Airtel utilise le solde USD Airtel. La trésorerie SENGA en FC ne change pas.
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="text-sm">
          <span className="text-gray-700">Opérateur</span>
          <select
            className="mt-1 block w-full rounded border border-gray-300 px-2 py-2 text-sm"
            value={provider}
            disabled={busy}
            onChange={(e) => {
              setProvider(e.target.value);
              setConfirming(false);
            }}
          >
            {PROVIDERS.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          <span className="text-gray-700">Numéro qui reçoit</span>
          <input
            className="mt-1 block w-full rounded border border-gray-300 px-2 py-2 text-sm"
            placeholder="+243…"
            value={phone}
            disabled={busy}
            onChange={(e) => {
              setPhone(e.target.value);
              setConfirming(false);
            }}
          />
        </label>
        <label className="text-sm">
          <span className="text-gray-700">Montant ($)</span>
          <input
            inputMode="decimal"
            className="mt-1 block w-full rounded border border-gray-300 px-2 py-2 text-sm"
            placeholder="100"
            value={amount}
            disabled={busy}
            onChange={(e) => {
              setAmount(e.target.value);
              setConfirming(false);
            }}
          />
        </label>
      </div>
      {!confirming ? (
        <button
          type="button"
          data-testid="usd-withdraw-start"
          className="rounded-lg bg-[#6C63FF] px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
          disabled={busy || !amount.trim() || !phone.trim()}
          onClick={() => check() && setConfirming(true)}
        >
          Retirer les dollars
        </button>
      ) : (
        <div className="rounded-lg border border-amber-300 bg-amber-50 p-3 text-sm space-y-2">
          <p>
            Envoyer <strong>{amountLabel}</strong> par <strong>{providerLabel}</strong> au <strong>{phone.trim()}</strong> ?
            C’est une vraie sortie d’argent.
          </p>
          <div className="flex gap-2">
            <button
              type="button"
              data-testid="usd-withdraw-confirm"
              className="rounded-lg bg-red-600 px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
              disabled={busy}
              onClick={send}
            >
              {busy ? "Envoi…" : "Oui, envoyer"}
            </button>
            <button
              type="button"
              className="rounded-lg border border-gray-300 px-4 py-2 text-sm"
              disabled={busy}
              onClick={() => setConfirming(false)}
            >
              Annuler
            </button>
          </div>
        </div>
      )}
      {result?.reference && (
        <button
          type="button"
          className="rounded-lg border border-gray-300 px-4 py-2 text-sm"
          disabled={busy}
          onClick={refresh}
        >
          Actualiser le statut
        </button>
      )}
      {error && <p className="text-sm text-red-600">{error}</p>}
      {result && (
        <div className="rounded border border-gray-200 bg-gray-50 p-3 text-sm space-y-1">
          <p>
            <span className="font-medium">Statut : </span>
            {result.success === false && !result.status
              ? "Refusé"
              : STATUS_FR[result.status ?? ""] ?? result.status ?? "—"}
          </p>
          {result.message && <p className="text-gray-600">{result.message}</p>}
          <p className="text-xs text-gray-500">Référence : {result.reference}</p>
        </div>
      )}
    </div>
  );
}
