"use client";

import { useEffect, useRef, useState } from "react";
import { phoneFromToken } from "@/lib/auth";
import { formatCdf, requestWithdrawOtp, topUpPartnerWallet, withdrawPartnerWallet } from "@/lib/api";
import { toUserErrorMessage } from "@/lib/user-messages";
import { PUBLIC_API_BASE } from "@/lib/public-api-base";
/** SerdiPay minimum (lowered to 1000 FC on 2026-11-30). */
const MIN_AMOUNT_CDF = 1000;

const PAYOUT_PHONE_KEY = "mova_restaurant_payout_phone";

const ALL_PROVIDERS = [
  { value: "ORANGE_MONEY", label: "Orange Money" },
  { value: "MPESA", label: "M-Pesa" },
  { value: "AIRTEL_MONEY", label: "Airtel Money" },
] as const;

type Props = {
  balanceCdf: number;
  walletAvailable?: boolean;
  onWithdrawn?: () => void;
};

export function PartnerWithdrawPanel({ balanceCdf, walletAvailable = true, onWithdrawn }: Props) {
  const [amount, setAmount] = useState("");
  const [topUpAmount, setTopUpAmount] = useState("");
  const [providers, setProviders] = useState<{ value: string; label: string }[]>(
    ALL_PROVIDERS.filter((p) => p.value !== "ORANGE_MONEY"),
  );
  const [provider, setProvider] = useState("MPESA");
  const [phone, setPhone] = useState("");
  const [otp, setOtp] = useState("000000");
  const [otpSent, setOtpSent] = useState(false);
  // Another number than the account's: confirm with the account PIN (never 000000).
  const [pinMode, setPinMode] = useState(false);
  const [loading, setLoading] = useState<"withdraw" | "topup" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const inFlight = useRef(false);

  useEffect(() => {
    const looksLikePhone = (v: string) => /^\+?\d[\d\s-]{7,}$/.test(v.trim());
    const saved = localStorage.getItem(PAYOUT_PHONE_KEY);
    if (saved && looksLikePhone(saved)) {
      setPhone(saved);
      return;
    }
    const fromToken = phoneFromToken();
    if (fromToken && looksLikePhone(fromToken)) setPhone(fromToken);
  }, []);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await fetch(`${PUBLIC_API_BASE}/api/public/client-config`);
        if (!res.ok) return;
        const data = (await res.json()) as {
          mobileMoney?: Record<string, Record<string, boolean>>;
        };
        const row = data.mobileMoney?.resto;
        if (!row || cancelled) return;
        const next = ALL_PROVIDERS.filter((p) => row[p.value] === true);
        if (next.length === 0) return;
        setProviders(next);
        setProvider((prev) => (next.some((p) => p.value === prev) ? prev : next[0].value));
      } catch {
        /* keep defaults (OM hidden) */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  function rememberPhone() {
    if (phone.trim()) localStorage.setItem(PAYOUT_PHONE_KEY, phone.trim());
  }

  function operatorPhoneMismatch(): string | null {
    const digits = phone.replace(/\D/g, "");
    const nsn = digits.startsWith("243")
      ? digits.slice(3)
      : digits.startsWith("0")
        ? digits.slice(1)
        : digits;
    if (nsn.length < 9) {
      return "Numéro Mobile Money invalide. Format : +243XXXXXXXXX";
    }
    const prefix = nsn.slice(0, 2);
    const prefixes: Record<string, string[]> = {
      ORANGE_MONEY: ["80", "84", "85", "89"],
      MPESA: ["81", "82", "83", "86"],
      AIRTEL_MONEY: ["96", "97", "98", "99"],
    };
    const allowed = prefixes[provider];
    if (!allowed) return null;
    if (allowed.includes(prefix)) return null;
    if (provider === "ORANGE_MONEY") {
      return "Ce numéro n’est pas un numéro Orange Money (préfixes 80, 84, 85, 89).";
    }
    if (provider === "MPESA") {
      return "Ce numéro n’est pas un numéro Vodacom M-Pesa (préfixes 81, 82, 83, 86).";
    }
    return "Ce numéro n’est pas un numéro Airtel Money (préfixes 96, 97, 98, 99).";
  }

  async function submitWithdraw() {
    if (inFlight.current) return;
    const amountCdf = Number(amount);
    if (!Number.isFinite(amountCdf) || amountCdf < MIN_AMOUNT_CDF) {
      setError("Montant minimum : 1 000 FC.");
      return;
    }
    if (amountCdf > balanceCdf) {
      setError("Montant supérieur au solde disponible.");
      return;
    }
    if (!phone.trim()) {
      setError("Numéro Mobile Money requis.");
      return;
    }
    const mismatch = operatorPhoneMismatch();
    if (mismatch) {
      setError(mismatch);
      return;
    }
    inFlight.current = true;
    setLoading("withdraw");
    setError(null);
    setSuccess(null);
    try {
      if (!otpSent) {
        const sent = await requestWithdrawOtp({
          amountCdf,
          provider,
          phone: phone.trim(),
        });
        if (sent.skipOtp) {
          const result = await withdrawPartnerWallet({
            amountCdf,
            provider,
            phone: phone.trim(),
          });
          rememberPhone();
          setSuccess(result.message ?? "Retrait initié avec succès.");
          setAmount("");
          setOtp("000000");
          setOtpSent(false);
          setPinMode(false);
          onWithdrawn?.();
          return;
        }
        setOtpSent(true);
        if (sent.pinRequired) {
          setPinMode(true);
          setOtp("");
        }
        setSuccess(sent.message ?? "Code envoyé au numéro de versement.");
        return;
      }
      if (!/^\d{6}$/.test(otp.trim())) {
        setError("Entrez le code à 6 chiffres (SMS ou e-mail).");
        return;
      }
      const result = await withdrawPartnerWallet({
        amountCdf,
        provider,
        phone: phone.trim(),
        otp: otp.trim(),
      });
      rememberPhone();
      setSuccess(result.message ?? "Retrait initié avec succès.");
      setAmount("");
      setOtp("000000");
      setOtpSent(false);
      setPinMode(false);
      onWithdrawn?.();
    } catch (e) {
      setError(toUserErrorMessage(e, "Retrait impossible"));
    } finally {
      inFlight.current = false;
      setLoading(null);
    }
  }

  async function submitTopUp() {
    if (inFlight.current) return;
    const amountCdf = Number(topUpAmount);
    if (!Number.isFinite(amountCdf) || amountCdf < MIN_AMOUNT_CDF) {
      setError("Montant minimum : 1 000 FC.");
      return;
    }
    if (!phone.trim()) {
      setError("Numéro Mobile Money requis.");
      return;
    }
    const mismatch = operatorPhoneMismatch();
    if (mismatch) {
      setError(mismatch);
      return;
    }
    inFlight.current = true;
    setLoading("topup");
    setError(null);
    setSuccess(null);
    try {
      const result = await topUpPartnerWallet({
        amountCdf,
        provider,
        phone: phone.trim(),
      });
      rememberPhone();
      setSuccess(result.message ?? "Recharge initiée. Confirmez sur votre téléphone.");
      setTopUpAmount("");
      onWithdrawn?.();
    } catch (e) {
      setError(toUserErrorMessage(e, "Recharge impossible"));
    } finally {
      inFlight.current = false;
      setLoading(null);
    }
  }

  if (!walletAvailable) {
    return (
      <section className="rounded-xl border border-gray-100 bg-white p-4">
        <h3 className="font-medium text-[#1A1A2E]">Portefeuille Mobile Money</h3>
        <p className="text-sm text-gray-500 mt-2">
          Recharge et retraits seront disponibles dès que le hub de paiement sera joignable.
        </p>
      </section>
    );
  }

  return (
    <section className="rounded-xl border border-gray-100 bg-white p-4 space-y-5">
      <div>
        <h3 className="font-medium text-[#1A1A2E]">Retirer vers Mobile Money</h3>
        <p className="text-sm text-gray-600 mt-1 leading-relaxed">
          Solde disponible : <strong>{formatCdf(balanceCdf)}</strong>. Choisissez l&apos;opérateur,
          le numéro qui recevra l&apos;argent, puis le montant (min. 2&nbsp;300&nbsp;FC).
        </p>
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-xs text-gray-500">
          Opérateur
          <select
            className="mt-1 w-full rounded-lg border border-gray-200 px-3 py-2 text-sm"
            value={provider}
            onChange={(e) => setProvider(e.target.value)}
          >
            {providers.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        <label className="text-xs text-gray-500">
          Numéro Mobile Money (+243…)
          <input
            className="mt-1 w-full rounded-lg border border-gray-200 px-3 py-2 text-sm"
            placeholder="+243812345678"
            value={phone}
            onChange={(e) => setPhone(e.target.value)}
          />
        </label>
      </div>
      <div className="space-y-2">
        <p className="text-sm font-medium text-[#1A1A2E]">Montant à retirer</p>
        <input
          type="number"
          min={MIN_AMOUNT_CDF}
          className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm"
          placeholder="5000"
          value={amount}
          onFocus={(e) => requestAnimationFrame(() => e.currentTarget.select())}
          onChange={(e) => setAmount(e.target.value)}
        />
        <label className="block text-xs text-gray-500">
          {pinMode ? "Code PIN de votre compte SENGA (6 chiffres)" : "Code à 6 chiffres"}
          <input
            className="mt-1 w-full rounded-lg border border-gray-200 px-3 py-2 text-sm"
            inputMode="numeric"
            maxLength={6}
            placeholder={pinMode ? "Votre code PIN" : "000000"}
            value={otp}
            onChange={(e) => setOtp(e.target.value.replace(/\D/g, "").slice(0, 6))}
          />
        </label>
        {pinMode ? (
          <p className="text-xs text-amber-800 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
            Retrait vers un autre numéro que celui de votre compte : saisissez le{' '}
            <strong>code PIN de votre compte SENGA</strong> (celui de la connexion).
          </p>
        ) : (
          <p className="text-xs text-amber-800 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
            SMS temporairement indisponibles : tous les clients confirment avec{' '}
            <strong>000000</strong> en attendant l&apos;achat des crédits SMS.
          </p>
        )}
        <button
          type="button"
          disabled={loading !== null || balanceCdf < MIN_AMOUNT_CDF}
          onClick={submitWithdraw}
          className="px-4 py-2.5 min-h-11 rounded-xl bg-orange-600 text-white text-sm font-semibold disabled:opacity-50 w-full"
        >
          {loading === "withdraw"
            ? "Retrait en cours…"
            : otpSent
              ? "Confirmer le retrait"
              : "Retirer"}
        </button>
        {balanceCdf < MIN_AMOUNT_CDF && (
          <p className="text-xs text-amber-800 bg-amber-50 border border-amber-100 rounded-lg px-3 py-2">
            Solde insuffisant pour un retrait (minimum 2&nbsp;300&nbsp;FC). Solde actuel :{" "}
            {formatCdf(balanceCdf)}.
          </p>
        )}
      </div>
      <details className="rounded-lg border border-gray-100 bg-gray-50 px-3 py-2">
        <summary className="text-sm font-medium text-gray-700 cursor-pointer">
          Recharger le solde (optionnel)
        </summary>
        <div className="mt-2 space-y-2">
          <p className="text-xs text-gray-500 leading-relaxed">
            Utile uniquement pour régler des frais plateforme ou des dettes — pas pour encaisser
            vos ventes (déjà sur le solde retirable).
          </p>
          <input
            type="number"
            min={MIN_AMOUNT_CDF}
            className="w-full rounded-lg border border-gray-200 px-3 py-2 text-sm bg-white"
            placeholder="1000"
            value={topUpAmount}
            onFocus={(e) => requestAnimationFrame(() => e.currentTarget.select())}
            onChange={(e) => setTopUpAmount(e.target.value)}
          />
          <button
            type="button"
            disabled={loading !== null}
            onClick={submitTopUp}
            className="px-4 py-2.5 min-h-11 rounded-xl bg-emerald-600 text-white text-sm font-medium disabled:opacity-50 w-full sm:w-auto"
          >
            {loading === "topup" ? "Recharge…" : "Recharger (min. 1 000 FC)"}
          </button>
        </div>
      </details>
      {success && <p className="text-sm text-green-700">{success}</p>}
      {error && <p className="text-sm text-red-600">{error}</p>}
    </section>
  );
}
