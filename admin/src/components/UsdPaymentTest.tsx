"use client";

import { useState } from "react";
import { fetchSerdiPayUsdTestStatus, startSerdiPayUsdTest, type UsdTestResult } from "@/lib/api";

const PROVIDERS = [
  { value: "MPESA", label: "M-Pesa" },
  { value: "AIRTEL_MONEY", label: "Airtel Money" },
  { value: "ORANGE_MONEY", label: "Orange Money" },
];

const STATUS_FR: Record<string, string> = {
  PENDING: "En attente",
  PROCESSING: "En cours",
  COMPLETED: "Réussi : SerdiPay a accepté l’opération en dollars",
  FAILED: "Échoué",
};

const DIRECTIONS = [
  { value: "COLLECT", label: "Recharge (le téléphone paie le compte marchand)" },
  { value: "PAYOUT", label: "Retrait (le compte marchand envoie au téléphone)" },
] as const;

/**
 * Super admin: test one real Mobile Money payment in US dollars (1 to 5 $) through the hub.
 * No SENGA wallet moves; the dollars land on the merchant USD balance at SerdiPay.
 */
export function UsdPaymentTest() {
  const [direction, setDirection] = useState<"COLLECT" | "PAYOUT">("COLLECT");
  const [provider, setProvider] = useState("MPESA");
  const [phone, setPhone] = useState("");
  const [amount, setAmount] = useState("1");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<UsdTestResult | null>(null);
  const [error, setError] = useState<string | null>(null);

  async function start() {
    setError(null);
    setResult(null);
    const amountUsd = Number(amount);
    if (!Number.isInteger(amountUsd) || amountUsd < 1 || amountUsd > 5) {
      setError("Montant entier entre 1 et 5 $.");
      return;
    }
    if (!phone.trim()) {
      setError("Indiquez le numéro Mobile Money à débiter.");
      return;
    }
    setBusy(true);
    try {
      setResult(await startSerdiPayUsdTest({ amountUsd, provider, phone: phone.trim(), direction }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Test impossible");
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
    <div className="space-y-3" data-testid="usd-payment-test">
      <div>
        <h2 className="font-semibold">Test de paiement en dollars (SerdiPay)</h2>
        <p className="text-sm text-gray-600 mt-1">
          Une vraie opération Mobile Money de 1 à 5 $. Recharge : le téléphone paie, les dollars arrivent sur le
          solde USD du compte marchand SerdiPay. Retrait : le compte marchand envoie les dollars au téléphone (il
          faut assez de solde USD chez cet opérateur, frais compris). Aucun portefeuille SENGA n’est touché.
        </p>
      </div>
      <div className="flex flex-wrap gap-4 text-sm">
        {DIRECTIONS.map((d) => (
          <label key={d.value} className="flex items-center gap-2">
            <input
              type="radio"
              name="usd-test-direction"
              data-testid={`usd-test-${d.value.toLowerCase()}`}
              checked={direction === d.value}
              disabled={busy}
              onChange={() => setDirection(d.value)}
            />
            {d.label}
          </label>
        ))}
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className="text-sm">
          <span className="text-gray-700">Opérateur</span>
          <select
            className="mt-1 block w-full rounded border border-gray-300 px-2 py-2 text-sm"
            value={provider}
            disabled={busy}
            onChange={(e) => setProvider(e.target.value)}
          >
            {PROVIDERS.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        <label className="text-sm">
          <span className="text-gray-700">{direction === "PAYOUT" ? "Numéro qui reçoit" : "Numéro à débiter"}</span>
          <input
            className="mt-1 block w-full rounded border border-gray-300 px-2 py-2 text-sm"
            placeholder="+243…"
            value={phone}
            disabled={busy}
            onChange={(e) => setPhone(e.target.value)}
          />
        </label>
        <label className="text-sm">
          <span className="text-gray-700">Montant ($)</span>
          <input
            type="number"
            min={1}
            max={5}
            step={1}
            className="mt-1 block w-full rounded border border-gray-300 px-2 py-2 text-sm"
            value={amount}
            disabled={busy}
            onChange={(e) => setAmount(e.target.value)}
          />
        </label>
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          data-testid="usd-test-start"
          className="rounded-lg bg-[#6C63FF] px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
          disabled={busy}
          onClick={start}
        >
          {busy ? "Envoi…" : "Lancer le test"}
        </button>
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
      </div>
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
