"use client";

import { useCallback, useEffect, useState } from "react";
import { ConnectionCard } from "@/components/ConnectionCard";
import { UsdRateCard } from "@/components/UsdRateCard";
import {
  addRestaurantDriver,
  fetchProfile,
  fetchRestaurantDrivers,
  isInternalFleetMode,
  removeRestaurantDriver,
  updateMenuSettings,
  updateRestaurantLocation,
  type CourierMode,
  type RestaurantFleetDriver,
} from "@/lib/api";
import { toUserErrorMessage } from "@/lib/user-messages";
import {
  COMMERCE_TYPE_LABELS_FR,
  commerceCopy,
  parseCommerceType,
  type CommerceType,
} from "@/lib/commerce-type";
import {
  playPartnerAlertChime,
  setPartnerSoundMuted,
  setPartnerSoundStyle,
  subscribePartnerAlertUi,
  unlockPartnerAlerts,
  type PartnerSoundStyle,
} from "@/lib/partner-alerts";
import { NumberField } from "@/components/NumberField";

export default function SettingsPage() {
  const [accepting, setAccepting] = useState(true);
  const [prepTime, setPrepTime] = useState(25);
  const [promo, setPromo] = useState("");
  const [name, setName] = useState("");
  const [cuisine, setCuisine] = useState("");
  const [commerceType, setCommerceType] = useState<CommerceType>("RESTAURANT");
  const [ownerPhone, setOwnerPhone] = useState<string | null>(null);
  const [ownerEmail, setOwnerEmail] = useState<string | null>(null);
  const [address, setAddress] = useState("");
  const [lat, setLat] = useState("");
  const [lng, setLng] = useState("");
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [locating, setLocating] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [canOperate, setCanOperate] = useState(true);
  const [docsReminder, setDocsReminder] = useState<string | null>(null);
  const [courierMode, setCourierMode] = useState<CourierMode>("PLATFORM");
  const [allowInternalCouriers, setAllowInternalCouriers] = useState(false);
  const [drivers, setDrivers] = useState<RestaurantFleetDriver[]>([]);
  const [driverLookup, setDriverLookup] = useState("");
  const [fleetBusy, setFleetBusy] = useState(false);
  const [soundEnabled, setSoundEnabled] = useState(false);
  const [needsUnlock, setNeedsUnlock] = useState(true);
  const [soundMuted, setSoundMuted] = useState(false);
  const [soundStyle, setSoundStyle] = useState<PartnerSoundStyle>("senga");
  const [soundTesting, setSoundTesting] = useState(false);
  const copy = commerceCopy(commerceType);

  useEffect(() => {
    return subscribePartnerAlertUi((ui) => {
      setSoundEnabled(ui.soundEnabled);
      setNeedsUnlock(ui.needsUnlock);
      setSoundMuted(ui.soundMuted);
      setSoundStyle(ui.soundStyle);
    });
  }, []);

  const load = useCallback(async () => {
    try {
      const p = await fetchProfile();
      setAccepting(p.isAcceptingOrders ?? true);
      setPrepTime(p.prepTimeMin ?? 25);
      setPromo("");
      setName(p.name ?? "");
      setCuisine(p.cuisine ?? "");
      setCommerceType(parseCommerceType(p.commerceType));
      setOwnerPhone(p.ownerPhone ?? null);
      setOwnerEmail(p.ownerEmail ?? null);
      setAddress(p.address ?? "");
      setLat(p.lat != null ? String(p.lat) : "");
      setLng(p.lng != null ? String(p.lng) : "");
      setCanOperate(p.canOperate !== false && p.kycStatus !== "PENDING" && p.kycStatus !== "REJECTED");
      setDocsReminder(
        p.documentsReminder?.active && p.documentsReminder.message
          ? p.documentsReminder.message
          : null,
      );
      const mode = (p.courierMode ?? "PLATFORM") as CourierMode;
      setCourierMode(mode);
      // PLATFORM (livreurs SENGA uniquement) → jamais afficher « Livreurs internes ».
      const allow = isInternalFleetMode(mode, p.allowInternalCouriers);
      setAllowInternalCouriers(allow);
      if (allow) {
        const fleet = await fetchRestaurantDrivers();
        const fleetMode = (fleet.courierMode as CourierMode) ?? mode;
        setCourierMode(fleetMode);
        if (!isInternalFleetMode(fleetMode, fleet.allowInternalCouriers)) {
          setAllowInternalCouriers(false);
          setDrivers([]);
        } else {
          setDrivers(fleet.drivers ?? []);
        }
      } else {
        setDrivers([]);
      }
    } catch (e) {
      setError(toUserErrorMessage(e, "Erreur"));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  function parseCoord(value: string): number | null {
    const n = Number.parseFloat(value.replace(",", "."));
    return Number.isFinite(n) ? n : null;
  }

  function useMyLocation() {
    if (!navigator.geolocation) {
      setError("Géolocalisation non disponible sur cet appareil.");
      return;
    }
    if (typeof window !== "undefined" && !window.isSecureContext) {
      setError("La géolocalisation nécessite HTTPS ou localhost (pas une IP http://).");
      return;
    }
    setLocating(true);
    setError(null);
    const onSuccess = (pos: GeolocationPosition) => {
      setLat(pos.coords.latitude.toFixed(6));
      setLng(pos.coords.longitude.toFixed(6));
      setLocating(false);
    };
    navigator.geolocation.getCurrentPosition(
      onSuccess,
      (err) => {
        if (err.code === err.TIMEOUT || err.code === err.POSITION_UNAVAILABLE) {
          navigator.geolocation.getCurrentPosition(
            onSuccess,
            () => {
              setError("Impossible d'obtenir votre position GPS.");
              setLocating(false);
            },
            { enableHighAccuracy: false, timeout: 20000, maximumAge: 60000 },
          );
          return;
        }
        setError("Impossible d'obtenir votre position GPS. Autorisez la localisation.");
        setLocating(false);
      },
      { enableHighAccuracy: true, timeout: 12000, maximumAge: 0 },
    );
  }

  async function save() {
    setSaving(true);
    setError(null);
    setMessage(null);
    try {
      const latNum = parseCoord(lat);
      const lngNum = parseCoord(lng);
      if (lat.trim() && latNum == null) throw new Error("Latitude invalide");
      if (lng.trim() && lngNum == null) throw new Error("Longitude invalide");
      if ((latNum != null && lngNum == null) || (latNum == null && lngNum != null)) {
        throw new Error("Renseignez latitude et longitude ensemble.");
      }
      await updateMenuSettings({
        isAcceptingOrders: accepting,
        prepTimeMin: prepTime,
        promotionLabel: promo.trim() || undefined,
      });
      if (address.trim() || name.trim() || cuisine.trim() || latNum != null || commerceType) {
        await updateRestaurantLocation({
          ...(name.trim() ? { name: name.trim() } : {}),
          ...(cuisine.trim() ? { cuisine: cuisine.trim() } : {}),
          commerceType,
          ...(address.trim() ? { address: address.trim() } : {}),
          ...(latNum != null && lngNum != null ? { lat: latNum, lng: lngNum } : {}),
        });
      }
      setMessage("Paramètres enregistrés");
      await load();
    } catch (e) {
      setError(toUserErrorMessage(e, "Échec"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="max-w-lg space-y-6">
        <h2 className="text-xl font-bold">Paramètres</h2>
        <p className="text-sm text-gray-500">
          Besoin d&apos;aide ? Ouvrez le{" "}
          <a href="/manuel" className="text-orange-700 underline font-medium">
            Manuel utilisateur
          </a>{" "}
          ou les{" "}
          <a href="/aide" className="text-orange-700 underline font-medium">
            Contacts
          </a>
          .
        </p>
        {!canOperate && (
          <p className="text-sm text-amber-900 bg-amber-50 rounded-xl px-3 py-2">
            Votre dossier n&apos;est pas encore validé. Vous ne pouvez pas accepter de commandes — ouvrez{" "}
            <a href="/dossier" className="underline font-medium">Mon dossier</a>.
          </p>
        )}
        {docsReminder && (
          <p className="text-sm text-violet-900 bg-violet-50 rounded-xl px-3 py-2">
            {docsReminder}{" "}
            <a href="/dossier" className="underline font-medium">
              Déposer les documents
            </a>
          </p>
        )}
        <ConnectionCard />
        <UsdRateCard />
        {loading ? (
          <p className="text-gray-400">Chargement…</p>
        ) : (
          <div className="bg-white rounded-2xl border p-6 space-y-5">
            <div className="space-y-3 pb-4 border-b">
              <h3 className="font-semibold text-sm text-gray-700">Établissement</h3>
              <label className="block text-sm">
                <span className="text-gray-600">Type de commerce</span>
                <select
                  className="mt-1 w-full rounded-xl border p-3 bg-white"
                  value={commerceType}
                  onChange={(e) => setCommerceType(parseCommerceType(e.target.value))}
                >
                  {(Object.keys(COMMERCE_TYPE_LABELS_FR) as CommerceType[]).map((key) => (
                    <option key={key} value={key}>
                      {COMMERCE_TYPE_LABELS_FR[key]}
                    </option>
                  ))}
                </select>
                <span className="mt-1 block text-xs text-gray-400">{copy.portalNavHint}</span>
              </label>
              {(ownerPhone || ownerEmail) && (
                <p className="text-sm text-gray-600 rounded-xl bg-gray-50 border px-3 py-2">
                  <span className="block text-xs text-gray-400 mb-0.5">Identifiants partenaire</span>
                  {[ownerPhone, ownerEmail].filter(Boolean).join(" · ")}
                </p>
              )}
              <label className="block text-sm">
                <span className="text-gray-600">{copy.nameLabel}</span>
                <input
                  className="mt-1 w-full rounded-xl border p-3"
                  placeholder="Ex. Chez Flore"
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                />
              </label>
              <label className="block text-sm">
                <span className="text-gray-600">{copy.specialtyLabel}</span>
                <input
                  className="mt-1 w-full rounded-xl border p-3"
                  placeholder={copy.specialtyPlaceholder}
                  value={cuisine}
                  onChange={(e) => setCuisine(e.target.value)}
                />
              </label>
              <label className="block text-sm">
                <span className="text-gray-600">Adresse</span>
                <input
                  className="mt-1 w-full rounded-xl border p-3"
                  placeholder="Ex. Gombe, Kinshasa"
                  value={address}
                  onChange={(e) => setAddress(e.target.value)}
                />
              </label>
              <div className="grid grid-cols-2 gap-3">
                <label className="block text-sm">
                  <span className="text-gray-600">Latitude</span>
                  <input
                    className="mt-1 w-full rounded-xl border p-3 font-mono text-sm"
                    placeholder="-4.3217"
                    value={lat}
                    onChange={(e) => setLat(e.target.value)}
                  />
                </label>
                <label className="block text-sm">
                  <span className="text-gray-600">Longitude</span>
                  <input
                    className="mt-1 w-full rounded-xl border p-3 font-mono text-sm"
                    placeholder="15.3125"
                    value={lng}
                    onChange={(e) => setLng(e.target.value)}
                  />
                </label>
              </div>
              <button
                type="button"
                disabled={locating}
                onClick={useMyLocation}
                className="w-full py-2 rounded-xl border border-orange-200 text-orange-700 text-sm font-medium disabled:opacity-60"
              >
                {locating ? "Localisation…" : "Utiliser ma position GPS"}
              </button>
              <p className="text-xs text-gray-400">{copy.visibilityGps}</p>
            </div>
            <label className="flex items-center justify-between gap-4">
              <span className="text-sm">Accepter les commandes</span>
              <input type="checkbox" checked={accepting} disabled={!canOperate} onChange={(e) => setAccepting(e.target.checked)} className="w-5 h-5" />
            </label>
            <div className="rounded-xl border border-slate-100 bg-slate-50 p-3 space-y-2">
              <p className="text-sm font-medium text-slate-700">Pause temporaire</p>
              <div className="flex flex-wrap gap-2">
                {[30, 60, 120].map((m) => (
                  <button
                    key={m}
                    type="button"
                    className="px-3 py-1.5 rounded-lg text-sm border bg-white hover:bg-orange-50"
                    onClick={async () => {
                      try {
                        const { patchHours } = await import("@/lib/api");
                        await patchHours({ pauseMinutes: m });
                        setMessage(`Pause ${m} min activée`);
                      } catch (e) {
                        setError(toUserErrorMessage(e, "Pause impossible"));
                      }
                    }}
                  >
                    {m} min
                  </button>
                ))}
                <button
                  type="button"
                  className="px-3 py-1.5 rounded-lg text-sm border bg-white hover:bg-emerald-50"
                  onClick={async () => {
                    try {
                      const { patchHours } = await import("@/lib/api");
                      await patchHours({ pausedUntil: null });
                      setMessage("Commerce réouvert");
                    } catch (e) {
                      setError(toUserErrorMessage(e, "Reprise impossible"));
                    }
                  }}
                >
                  Reprendre
                </button>
              </div>
              <p className="text-xs text-slate-500">Les commandes sont refusées pendant la pause (hors horaires aussi).</p>
            </div>
            <label className="block text-sm">
              <span className="text-gray-600">Temps de préparation (minutes)</span>
              <NumberField
                min={5}
                max={120}
                emptyAsNull={false}
                className="mt-1 w-full rounded-xl border p-3"
                value={prepTime}
                onChange={(n) => setPrepTime(n == null || n <= 0 ? 0 : Math.round(n))}
              />
            </label>
            <label className="block text-sm">
              <span className="text-gray-600">Promotion (optionnel)</span>
              <input
                className="mt-1 w-full rounded-xl border p-3"
                placeholder="Ex. -10% aujourd'hui"
                value={promo}
                onChange={(e) => setPromo(e.target.value)}
              />
            </label>
            <button
              type="button"
              disabled={saving}
              onClick={save}
              className="w-full py-3 rounded-xl bg-[#FF6B35] text-white font-medium disabled:opacity-60"
            >
              {saving ? "Enregistrement…" : "Enregistrer"}
            </button>
            {message && <p className="text-sm text-green-700">{message}</p>}
            {error && <p className="text-sm text-red-600">{error}</p>}
            <p className="text-xs text-gray-400">
              Gérez les {copy.itemNounPlural} et photos dans l&apos;onglet{" "}
              <a href={copy.catalogHref} className="text-orange-600 underline">
                {copy.settingsCatalogLinkLabel}
              </a>
              .
            </p>
          </div>
        )}

        {!loading && (
          <div className="bg-white rounded-2xl border p-6 space-y-4">
            <h3 className="font-semibold text-sm text-gray-700">Son des notifications</h3>
            <p className="text-xs text-gray-500">
              Alertes pour les nouvelles commandes et paiements. Le navigateur peut exiger un clic
              pour autoriser le son.
            </p>
            {needsUnlock && (
              <button
                type="button"
                onClick={() => void unlockPartnerAlerts({ fromBanner: true })}
                className="w-full py-2.5 rounded-xl bg-orange-600 text-white text-sm font-medium"
              >
                Activer le son du navigateur
              </button>
            )}
            <label className="flex items-center justify-between gap-4">
              <span className="text-sm">
                Son des alertes
                <span className="block text-xs text-gray-400">
                  {soundMuted
                    ? "Coupé (toasts sans bip)"
                    : needsUnlock
                      ? "Autorisation navigateur requise"
                      : "Activé"}
                </span>
              </span>
              <input
                type="checkbox"
                className="w-5 h-5"
                checked={!soundMuted}
                onChange={(e) => {
                  const on = e.target.checked;
                  setPartnerSoundMuted(!on);
                  if (on) {
                    void unlockPartnerAlerts({ fromBanner: true });
                  }
                }}
              />
            </label>
            <fieldset className="space-y-2" disabled={soundMuted}>
              <legend className="text-sm text-gray-600 mb-1">Choix du son</legend>
              <label className="flex items-center gap-2 text-sm cursor-pointer">
                <input
                  type="radio"
                  name="partner-sound-style"
                  checked={soundStyle === "senga"}
                  onChange={() => setPartnerSoundStyle("senga")}
                />
                Son SENGA Partenaire
              </label>
              <label className="flex items-center gap-2 text-sm cursor-pointer">
                <input
                  type="radio"
                  name="partner-sound-style"
                  checked={soundStyle === "chime"}
                  onChange={() => setPartnerSoundStyle("chime")}
                />
                Mélodie courte (navigateur)
              </label>
            </fieldset>
            <button
              type="button"
              disabled={soundTesting || soundMuted}
              onClick={async () => {
                setSoundTesting(true);
                try {
                  if (needsUnlock || !soundEnabled) {
                    await unlockPartnerAlerts({ fromBanner: true });
                  } else {
                    await playPartnerAlertChime();
                  }
                } finally {
                  setSoundTesting(false);
                }
              }}
              className="w-full py-2.5 rounded-xl border border-orange-200 text-orange-700 text-sm font-medium disabled:opacity-60"
            >
              {soundTesting ? "Test…" : "Tester le son"}
            </button>
          </div>
        )}

        {!loading && !allowInternalCouriers && (
          <div className="bg-white rounded-2xl border p-6 space-y-2">
            <h3 className="font-semibold text-sm text-gray-700">Livraison</h3>
            <p className="text-sm text-gray-600">
              Les livraisons sont assurées par les livreurs SENGA. Vous ne gérez pas de flotte interne.
            </p>
            <p className="text-xs text-gray-400">
              Pour activer vos propres livreurs, le SuperAdmin SENGA doit autoriser cette option sur votre compte.
            </p>
          </div>
        )}

        {!loading && allowInternalCouriers && (
          <div className="bg-white rounded-2xl border p-6 space-y-4">
            <h3 className="font-semibold text-sm text-gray-700">Livreurs internes</h3>
            <p className="text-xs text-gray-500">
              Mode activé par SENGA :{" "}
              <strong>
                {courierMode === "OWN"
                  ? "vos livreurs uniquement"
                  : courierMode === "HYBRID"
                    ? "vos livreurs + SENGA"
                    : "SENGA"}
              </strong>
              . Ajoutez des livreurs déjà inscrits dans l&apos;app SENGA (téléphone +243… ou e-mail).
              Sur une commande prête, vous pourrez choisir le livreur.
            </p>
            <div className="flex gap-2">
              <input
                className="flex-1 rounded-xl border p-3 text-sm"
                placeholder="Téléphone (+243…) ou e-mail du livreur"
                value={driverLookup}
                onChange={(e) => setDriverLookup(e.target.value)}
                autoComplete="off"
              />
              <button
                type="button"
                disabled={fleetBusy || !driverLookup.trim()}
                onClick={async () => {
                  setFleetBusy(true);
                  setError(null);
                  try {
                    const q = driverLookup.trim();
                    const payload = q.includes("@")
                      ? { email: q.toLowerCase() }
                      : { phone: q };
                    await addRestaurantDriver(payload);
                    setDriverLookup("");
                    const fleet = await fetchRestaurantDrivers();
                    setDrivers(fleet.drivers ?? []);
                  } catch (err) {
                    setError(
                      toUserErrorMessage(
                        err,
                        "Livreur introuvable. Il doit déjà avoir un compte livreur SENGA (téléphone ou e-mail).",
                      ),
                    );
                  } finally {
                    setFleetBusy(false);
                  }
                }}
                className="px-4 rounded-xl bg-orange-600 text-white text-sm disabled:opacity-60"
              >
                Ajouter
              </button>
            </div>
            {drivers.length === 0 ? (
              <p className="text-xs text-gray-400">Aucun livreur interne pour l&apos;instant.</p>
            ) : (
              <ul className="space-y-2">
                {drivers.map((d) => (
                  <li
                    key={d.id}
                    className="flex items-center justify-between text-sm border rounded-xl px-3 py-2"
                  >
                    <span>
                      {d.phone || d.email || d.name || "Livreur"}
                      {d.isActive ? "" : " (inactif)"}
                    </span>
                    <button
                      type="button"
                      disabled={fleetBusy}
                      onClick={async () => {
                        if (!window.confirm("Retirer ce livreur de votre flotte ? Il ne recevra plus vos commandes.")) return;
                        setFleetBusy(true);
                        try {
                          await removeRestaurantDriver(d.driverUserId);
                          setDrivers((prev) => prev.filter((x) => x.id !== d.id));
                        } catch (err) {
                          setError(toUserErrorMessage(err, "Retrait impossible."));
                        } finally {
                          setFleetBusy(false);
                        }
                      }}
                      className="text-red-600 text-xs"
                    >
                      Retirer
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
    </div>
  );
}
