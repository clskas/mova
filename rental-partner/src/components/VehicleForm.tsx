"use client";

import { VehiclePhotosUpload } from "@/components/VehiclePhotosUpload";
import { ListingDescriptionField } from "@/components/ListingDescriptionField";
import { MOVA_CITIES } from "@/lib/mova-cities";
import { useEffect, useState } from "react";
import { DUAL_CURRENCY_OFF, fetchMyDualCurrency, usdToCdf, type DualCurrency } from "@/lib/currency";

export type VehicleFormState = {
  name: string;
  make: string;
  model: string;
  category: string;
  transmission: string;
  city: string;
  seats: string;
  dailyRateCdf: string;
  /** Daily rate in dollars, "" = priced in FC. */
  dailyRateUsd: string;
  hourlyRateCdf: string;
  depositCdf: string;
  ownerName: string;
  ownerContactPhone: string;
  features: string;
  imageUrl: string | null;
  photoUrls: string[];
  description: string;
};

export const EMPTY_VEHICLE_FORM: VehicleFormState = {
  name: "",
  make: "",
  model: "",
  category: "ECONOMY",
  transmission: "MANUAL",
  city: "Kinshasa",
  seats: "5",
  dailyRateCdf: "",
  dailyRateUsd: "",
  hourlyRateCdf: "",
  depositCdf: "100000",
  ownerName: "",
  ownerContactPhone: "",
  features: "",
  imageUrl: null,
  photoUrls: [],
  description: "",
};

const CATEGORIES = [
  { value: "ECONOMY", label: "Économique" },
  { value: "SUV", label: "SUV" },
  { value: "PREMIUM", label: "Premium" },
  { value: "VAN", label: "Utilitaire" },
];

const inputClass = "mt-1 w-full rounded-xl border border-gray-200 p-3 text-sm";

type Props = {
  form: VehicleFormState;
  onChange: (form: VehicleFormState) => void;
  onSubmit: (e: React.FormEvent) => void;
  saving: boolean;
  error: string | null;
  submitLabel: string;
  onPhotoError?: (msg: string) => void;
  lockIdentityFields?: boolean;
};

export function VehicleForm({ form, onChange, onSubmit, saving, error, submitLabel, onPhotoError, lockIdentityFields }: Props) {
  const locked = lockIdentityFields === true;
  const [fx, setFx] = useState<DualCurrency>(DUAL_CURRENCY_OFF);
  useEffect(() => {
    let cancelled = false;
    void fetchMyDualCurrency().then((v) => {
      if (!cancelled) setFx(v);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  const inUsd = fx.enabled && form.dailyRateUsd.trim() !== "";
  const lockedClass = locked ? `${inputClass} bg-gray-50 text-gray-500 cursor-not-allowed` : inputClass;
  return (
    <form onSubmit={onSubmit} className="bg-white rounded-2xl border shadow-sm p-6 space-y-4">
      {locked && (
        <p className="text-sm text-indigo-700 bg-indigo-50 rounded-xl px-3 py-2">
          Véhicule publié : seuls tarifs, photo, équipements et caution sont modifiables.
        </p>
      )}
      <label className="block text-sm">
        <span className="text-gray-600">Nom affiché *</span>
        <input
          required
          readOnly={locked}
          className={locked ? lockedClass : inputClass}
          value={form.name}
          onChange={(e) => onChange({ ...form, name: e.target.value })}
          placeholder="Ex. Toyota RAV4 2022"
        />
      </label>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block text-sm">
          <span className="text-gray-600">Marque</span>
          <input readOnly={locked} className={locked ? lockedClass : inputClass} value={form.make} onChange={(e) => onChange({ ...form, make: e.target.value })} />
        </label>
        <label className="block text-sm">
          <span className="text-gray-600">Modèle</span>
          <input readOnly={locked} className={locked ? lockedClass : inputClass} value={form.model} onChange={(e) => onChange({ ...form, model: e.target.value })} />
        </label>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block text-sm">
          <span className="text-gray-600">Catégorie *</span>
          <select
            disabled={locked}
            className={locked ? lockedClass : inputClass}
            value={form.category}
            onChange={(e) => onChange({ ...form, category: e.target.value })}
          >
            {CATEGORIES.map((c) => (
              <option key={c.value} value={c.value}>
                {c.label}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-sm">
          <span className="text-gray-600">Transmission</span>
          <select
            disabled={locked}
            className={locked ? lockedClass : inputClass}
            value={form.transmission}
            onChange={(e) => onChange({ ...form, transmission: e.target.value })}
          >
            <option value="MANUAL">Manuelle</option>
            <option value="AUTO">Automatique</option>
          </select>
        </label>
      </div>
      <div className="grid gap-4 sm:grid-cols-3">
        <label className="block text-sm">
          <span className="text-gray-600">Ville</span>
          <select disabled={locked} className={locked ? lockedClass : inputClass} value={form.city} onChange={(e) => onChange({ ...form, city: e.target.value })}>
            {MOVA_CITIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-sm">
          <span className="text-gray-600">Places</span>
          <input readOnly={locked} className={locked ? lockedClass : inputClass} value={form.seats} onChange={(e) => onChange({ ...form, seats: e.target.value })} />
        </label>
        {fx.enabled && (
          <label className="block text-sm">
            <span className="text-gray-600">Monnaie du tarif</span>
            <select
              data-testid="vehicle-rate-currency"
              className={inputClass}
              value={inUsd ? "USD" : "CDF"}
              onChange={(e) =>
                onChange(
                  e.target.value === "USD"
                    ? { ...form, dailyRateUsd: form.dailyRateUsd || "1", dailyRateCdf: String(usdToCdf(Number(form.dailyRateUsd || 1), fx.usdToCdfRate)) }
                    : { ...form, dailyRateUsd: "" },
                )
              }
            >
              <option value="CDF">Francs congolais (FC)</option>
              <option value="USD">Dollars américains ($)</option>
            </select>
          </label>
        )}
        {inUsd ? (
          <label className="block text-sm">
            <span className="text-gray-600">Tarif / jour ($) *</span>
            <input
              required
              type="number"
              min={0.01}
              step="0.01"
              className={inputClass}
              value={form.dailyRateUsd}
              onFocus={(e) => requestAnimationFrame(() => e.currentTarget.select())}
              onChange={(e) =>
                onChange({
                  ...form,
                  dailyRateUsd: e.target.value,
                  dailyRateCdf: String(usdToCdf(Number(e.target.value), fx.usdToCdfRate)),
                })
              }
            />
            <span className="text-xs text-gray-500">
              Le client paie en FC : {Number(form.dailyRateCdf || 0).toLocaleString("fr-FR")} FC par jour au taux
              de 1 $ = {fx.usdToCdfRate.toLocaleString("fr-FR")} FC, à régler dans Paramètres.
            </span>
          </label>
        ) : (
          <label className="block text-sm">
            <span className="text-gray-600">Tarif / jour (FC) *</span>
            <input
              required
              type="number"
              min={1}
              className={inputClass}
              value={form.dailyRateCdf}
              onFocus={(e) => requestAnimationFrame(() => e.currentTarget.select())}
              onChange={(e) => onChange({ ...form, dailyRateCdf: e.target.value })}
            />
          </label>
        )}
      </div>
      <label className="block text-sm">
        <span className="text-gray-600">Tarif / heure (FC)</span>
        <input
          type="number"
          min={1}
          className={inputClass}
          value={form.hourlyRateCdf}
          onFocus={(e) => requestAnimationFrame(() => e.currentTarget.select())}
          onChange={(e) => onChange({ ...form, hourlyRateCdf: e.target.value })}
          placeholder="Optionnel — calculé depuis le tarif jour si vide"
        />
      </label>
      <label className="block text-sm">
        <span className="text-gray-600">Caution (FC)</span>
        <input className={inputClass} value={form.depositCdf} onChange={(e) => onChange({ ...form, depositCdf: e.target.value })} />
      </label>
      <label className="block text-sm">
        <span className="text-gray-600">Équipements (virgules)</span>
        <input
          className={inputClass}
          value={form.features}
          onChange={(e) => onChange({ ...form, features: e.target.value })}
          placeholder="Climatisation, GPS, Diesel"
        />
      </label>
      <VehiclePhotosUpload
        value={form.photoUrls}
        onChange={(urls) => onChange({ ...form, photoUrls: urls, imageUrl: urls[0] ?? null })}
        onError={onPhotoError}
      />
      <ListingDescriptionField
        value={form.description}
        onChange={(description) => onChange({ ...form, description })}
        vehicle={() => vehicleFormPayload(form)}
      />
      {error && <p className="text-sm text-red-600">{error}</p>}
      <button
        type="submit"
        disabled={saving}
        className="w-full py-3 rounded-xl bg-indigo-600 text-white font-medium disabled:opacity-60"
      >
        {saving ? "Enregistrement…" : submitLabel}
      </button>
    </form>
  );
}

export function vehicleFormPayload(form: VehicleFormState) {
  const features = form.features
    .split(",")
    .map((f) => f.trim())
    .filter(Boolean);
  return {
    name: form.name.trim(),
    make: form.make.trim() || undefined,
    model: form.model.trim() || undefined,
    category: form.category,
    transmission: form.transmission,
    city: form.city.trim() || "Kinshasa",
    seats: Number(form.seats) || 5,
    dailyRateCdf: Number(form.dailyRateCdf),
    ...(form.dailyRateUsd.trim() && Number(form.dailyRateUsd) > 0 ? { dailyRateUsd: Number(form.dailyRateUsd) } : {}),
    ...(form.hourlyRateCdf.trim() ? { hourlyRateCdf: Number(form.hourlyRateCdf) } : {}),
    depositCdf: Number(form.depositCdf) || 100000,
    ownerName: form.ownerName.trim() || undefined,
    ownerContactPhone: form.ownerContactPhone.trim() || undefined,
    features,
    imageUrl: form.photoUrls[0] ?? form.imageUrl ?? undefined,
    photoUrls: form.photoUrls,
    description: form.description.trim(),
  };
}
