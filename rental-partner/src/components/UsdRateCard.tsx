"use client";

import { useEffect, useState } from "react";
import { NumberField } from "@/components/NumberField";
import { fetchProfile, updateUsdRate, type PartnerUsdRate } from "@/lib/api";
import { usdToCdf } from "@/lib/currency";
import { toUserErrorMessage } from "@/lib/user-messages";

const MIN = 500;
const MAX = 20000;
const fc = (n: number) => `${n.toLocaleString("fr-FR")} FC`;

/** The partner's own dollar rate; without one, the SENGA rate applies. */
export function UsdRateCard() {
  const [rate, setRate] = useState<PartnerUsdRate | null>(null);
  const [value, setValue] = useState<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchProfile()
      .then((p) => {
        if (cancelled || !p.usdRate) return;
        setRate(p.usdRate);
        setValue(p.usdRate.own);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, []);

  if (!rate) return null;

  const valid = value != null && value >= MIN && value <= MAX;
  const farFromSenga = valid && rate.senga > 0 && Math.abs(value - rate.senga) / rate.senga > 0.1;

  async function save(next: number | null) {
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const saved = await updateUsdRate(next);
      setRate(saved);
      setValue(saved.own);
      setMessage(saved.own ? `Votre taux est enregistré : 1 $ = ${fc(saved.own)}.` : "Vous suivez de nouveau le taux SENGA.");
    } catch (e) {
      setError(toUserErrorMessage(e, "Taux non enregistré"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="bg-white rounded-2xl border p-6 space-y-3" data-testid="usd-rate-card">
      <h3 className="font-semibold text-sm text-gray-700">Taux du dollar</h3>
      <p className="text-sm text-gray-600">
        Vos prix en dollars sont convertis en francs à ce taux. Taux SENGA :{" "}
        {rate.senga > 0 ? `1 $ = ${fc(rate.senga)}` : "pas encore fixé"}.
      </p>
      {!rate.enabled && (
        <p className="text-sm text-amber-900 bg-amber-50 rounded-xl px-3 py-2">
          Les prix en dollars ne sont pas activés par SENGA pour le moment. Votre taux servira dès leur activation.
        </p>
      )}
      <label className="block text-sm">
        <span className="text-gray-600">Mon taux (FC pour 1 $)</span>
        <NumberField
          min={MIN}
          max={MAX}
          step="0.01"
          className="mt-1 w-full rounded-xl border p-3"
          placeholder={rate.senga > 0 ? `Taux SENGA : ${rate.senga}` : "Ex. 2300"}
          value={value}
          onChange={(n) => {
            setValue(n);
            setMessage(null);
          }}
        />
      </label>
      {valid && <p className="text-xs text-gray-500">Exemple : un véhicule à 10 $ coûte {fc(usdToCdf(10, value))} par jour.</p>}
      {value != null && !valid && (
        <p className="text-xs text-red-600">Le taux doit être compris entre 500 et 20 000 FC pour 1 $.</p>
      )}
      {farFromSenga && (
        <p className="text-sm text-amber-900 bg-amber-50 rounded-xl px-3 py-2">
          Ce taux s&apos;écarte de plus de 10 % du taux SENGA. Vérifiez-le avant d&apos;enregistrer.
        </p>
      )}
      <p className="text-xs text-gray-500">Vos véhicules au tarif en dollars suivent aussitôt ce taux. Les réservations déjà faites gardent leur prix.</p>
      {error && <p className="text-sm text-red-600">{error}</p>}
      {message && <p className="text-sm text-emerald-700">{message}</p>}
      <button
        type="button"
        disabled={saving || !valid || value === rate.own}
        onClick={() => void save(value)}
        className="w-full py-3 rounded-xl bg-indigo-600 text-white font-medium disabled:opacity-60"
      >
        {saving ? "Enregistrement…" : "Enregistrer mon taux"}
      </button>
      {rate.own != null && (
        <button
          type="button"
          disabled={saving}
          onClick={() => void save(null)}
          className="w-full py-2 rounded-xl border text-sm text-gray-700 disabled:opacity-60"
        >
          Revenir au taux SENGA
        </button>
      )}
    </div>
  );
}
