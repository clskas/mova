"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useAdmin } from "@/components/AdminProvider";
import { BtnPrimary, Card, ErrorBanner, FieldLabel, LoadingState, PageHeader, SelectInput, TextInput } from "@/components/ui";
import { formatCdf } from "@/lib/api";
import { ElectricityCitiesEditor } from "@/components/ElectricityCitiesEditor";
import {
  DAY_OPTIONS,
  fetchElectricitySettings,
  formatUsd,
  previewFeeUsdCents,
  saveElectricitySettings,
  type ElectricitySettings,
} from "@/lib/electricity";

/** Champs numériques saisis en texte, convertis à l'enregistrement. */
type NumKey =
  | "enkaRateCdfPerUsd"
  | "feeFixedUsd"
  | "feePercent"
  | "minAmountUsd"
  | "maxAmountUsd"
  | "openHour"
  | "closeHour"
  | "agentSharePercent"
  | "dailyAdvanceCdf"
  | "resellerLowThresholdCdf";
const NUM_KEYS: NumKey[] = [
  "enkaRateCdfPerUsd",
  "feeFixedUsd",
  "feePercent",
  "minAmountUsd",
  "maxAmountUsd",
  "openHour",
  "closeHour",
  "agentSharePercent",
  "dailyAdvanceCdf",
  "resellerLowThresholdCdf",
];

function Section({ n, title, help, children }: { n: number; title: string; help: string; children: React.ReactNode }) {
  return (
    <Card className="p-5 space-y-3">
      <div>
        <h2 className="font-semibold text-[#1A1A2E]">
          {n}. {title}
        </h2>
        <p className="text-sm text-gray-500">{help}</p>
      </div>
      {children}
    </Card>
  );
}

export default function CourantEnkaReglagesPage() {
  const { canWrite } = useAdmin();
  const readOnly = !canWrite("courant-enka-reglages");
  const [form, setForm] = useState<ElectricitySettings | null>(null);
  const [nums, setNums] = useState<Record<NumKey, string>>({} as Record<NumKey, string>);
  const [hoursLabel, setHoursLabel] = useState("");
  const [vendorConnected, setVendorConnected] = useState(false);
  const [rateStale, setRateStale] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);

  const apply = (res: {
    settings: ElectricitySettings;
    hoursLabel: string;
    vendorConnected?: boolean;
    rateStale?: boolean;
  }) => {
    setForm(res.settings);
    setVendorConnected(res.vendorConnected === true);
    setRateStale(res.rateStale === true);
    setHoursLabel(res.hoursLabel);
    setNums(Object.fromEntries(NUM_KEYS.map((k) => [k, String(res.settings[k])])) as Record<NumKey, string>);
  };

  useEffect(() => {
    fetchElectricitySettings()
      .then(apply)
      .catch((e) => setError(e instanceof Error ? e.message : "Chargement impossible"));
  }, []);

  if (!form) return error ? <ErrorBanner message={error} /> : <LoadingState message="Chargement des réglages…" />;

  const set = <K extends keyof ElectricitySettings>(key: K, value: ElectricitySettings[K]) => {
    setSaved(false);
    setForm({ ...form, [key]: value });
  };
  const setNum = (key: NumKey, value: string) => {
    setSaved(false);
    setNums({ ...nums, [key]: value });
  };
  const numVal = (key: NumKey) => {
    const v = Number(String(nums[key] ?? "").replace(/\s/g, "").replace(",", "."));
    return Number.isFinite(v) ? v : form[key];
  };
  const numField = (key: NumKey, label: string, suffix?: string) => (
    <label className="block">
      <FieldLabel>{label}</FieldLabel>
      <div className="flex items-center gap-2">
        <TextInput value={nums[key] ?? ""} onChange={(v) => setNum(key, v)} inputMode="decimal" disabled={readOnly} />
        {suffix ? <span className="text-sm text-gray-500">{suffix}</span> : null}
      </div>
    </label>
  );

  const preview = { ...form, feeFixedUsd: numVal("feeFixedUsd"), feePercent: numVal("feePercent") };
  const rate = numVal("enkaRateCdfPerUsd");
  const exampleFeeCents = previewFeeUsdCents(preview, 2000);
  const inCdf = (cents: number) => (rate > 0 ? ` = ${formatCdf(Math.round((cents * rate) / 100))}` : "");
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const patch: Partial<ElectricitySettings> = { ...form };
      for (const k of NUM_KEYS) patch[k] = numVal(k);
      apply(await saveElectricitySettings(patch));
      setSaved(true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Enregistrement impossible");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4 max-w-3xl">
      <PageHeader
        title="Sombela nga Courant — réglages"
        subtitle="Achat de courant prépayé Enka par un agent SENGA. Les changements s’appliquent aux nouvelles commandes."
        action={
          <Link href="/courant-enka" className="text-sm text-[#6C63FF] hover:underline">
            Voir les commandes
          </Link>
        }
      />

      <Card className="p-5">
        <label className="flex items-center gap-3">
          <input
            type="checkbox"
            className="h-5 w-5"
            checked={form.enabled}
            disabled={readOnly}
            onChange={(e) => set("enabled", e.target.checked)}
          />
          <span>
            <span className="font-semibold">Service ouvert aux clients</span>
            <span className="block text-sm text-gray-500">
              Décoché : la tuile « Sombela nga Courant » indique que le service n’est pas encore disponible.
            </span>
          </span>
        </label>
      </Card>

      <Card className="p-5 space-y-3">
        <div>
          <h2 className="font-semibold text-[#1A1A2E]">Emplacement de la tuile dans l’app</h2>
          <p className="text-sm text-gray-500">Où le client trouve « Sombela nga Courant ».</p>
        </div>
        <SelectInput
          value={form.tilePlacement}
          disabled={readOnly}
          onChange={(v) => set("tilePlacement", v as ElectricitySettings["tilePlacement"])}
          options={[
            { value: "DELIVERY", label: "Dans la tuile « Livraisons » (par défaut)" },
            { value: "HOME", label: "Sur l’accueil, à côté de « Livraisons »" },
          ]}
        />
      </Card>

      <Card className="p-5 space-y-3">
        <div>
          <h2 className="font-semibold text-[#1A1A2E]">Taux Enka du dollar</h2>
          <p className="text-sm text-gray-500">
            Enka vend le courant en dollars et fixe son taux. Le client choisit un montant en $ et paie en FC
            (portefeuille ou Mobile Money) ou en $ (Mobile Money). Le taux est figé à chaque commande.
          </p>
        </div>
        {numField("enkaRateCdfPerUsd", "Taux Enka : 1 $ =", "FC")}
        <p className={`text-sm ${rateStale ? "text-amber-700 font-medium" : "text-gray-600"}`}>
          {!form.enkaRateCdfPerUsd
            ? "Taux non réglé : le service reste fermé aux clients tant qu’il n’est pas renseigné."
            : form.enkaRateUpdatedAt
              ? `Dernière mise à jour : ${new Date(form.enkaRateUpdatedAt).toLocaleString("fr-FR")}.`
              : "Date de mise à jour inconnue."}
          {form.enkaRateCdfPerUsd && rateStale ? " Plus de 7 jours : vérifiez le taux au guichet Enka." : ""}
        </p>
      </Card>

      <Section n={1} title="Frais SENGA par commande" help="Ajoutés au montant du courant, payés par le client.">
        <SelectInput
          value={form.feeMode}
          disabled={readOnly}
          onChange={(v) => set("feeMode", v as ElectricitySettings["feeMode"])}
          options={[
            { value: "FIXED", label: "Montant fixe" },
            { value: "PERCENT", label: "Pourcentage du montant" },
            { value: "FREE", label: "Gratuit" },
          ]}
        />
        {form.feeMode === "FIXED" ? numField("feeFixedUsd", "Frais fixes", "$") : null}
        {form.feeMode === "PERCENT" ? numField("feePercent", "Pourcentage", "%") : null}
        <p className="text-sm text-gray-600">
          Exemple : pour 20 $ de courant, le client paie {formatUsd((2000 + exampleFeeCents) / 100)}
          {inCdf(2000 + exampleFeeCents)} (frais {formatUsd(exampleFeeCents / 100)}).
        </p>
      </Section>

      <Section n={2} title="Montant de courant" help="Limites du montant que le client peut commander, en dollars comme chez Enka.">
        <div className="grid gap-3 sm:grid-cols-2">
          {numField("minAmountUsd", "Minimum", "$")}
          {numField("maxAmountUsd", "Maximum", "$")}
        </div>
      </Section>

      <Section n={3} title="Horaires du guichet Enka" help={`Actuellement : ${hoursLabel} (heure de Kinshasa).`}>
        <div className="flex flex-wrap gap-2">
          {DAY_OPTIONS.map((d) => {
            const on = form.openDays.includes(d.value);
            return (
              <button
                key={d.value}
                type="button"
                disabled={readOnly}
                onClick={() =>
                  set(
                    "openDays",
                    on ? form.openDays.filter((x) => x !== d.value) : [...form.openDays, d.value].sort(),
                  )
                }
                className={`rounded-full border px-4 py-2 text-sm ${on ? "bg-[#6C63FF] text-white border-[#6C63FF]" : "border-gray-200"}`}
              >
                {d.label}
              </button>
            );
          })}
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {numField("openHour", "Ouverture", "h")}
          {numField("closeHour", "Fermeture", "h")}
        </div>
        <FieldLabel>Hors de ces horaires</FieldLabel>
        <SelectInput
          value={form.hoursMode}
          disabled={readOnly}
          onChange={(v) => set("hoursMode", v as ElectricitySettings["hoursMode"])}
          options={[
            { value: "OPEN_WITH_NOTICE", label: "Accepter les commandes (traitées à l’ouverture, client prévenu)" },
            { value: "BLOCK_OUTSIDE", label: "Refuser les commandes" },
          ]}
        />
      </Section>

      <Section
        n={4}
        title="Agents"
        help="Pour créer un agent : Utilisateurs → compte staff (rôle Support) → cocher seulement « Sombela nga Courant — traiter les commandes »."
      >
        <SelectInput
          value={form.agentsMode}
          disabled={readOnly}
          onChange={(v) => set("agentsMode", v as ElectricitySettings["agentsMode"])}
          options={[
            { value: "MULTIPLE", label: "Plusieurs agents : chacun « prend » une commande avant d’aller au guichet" },
            { value: "SINGLE", label: "Un seul agent : il traite directement les commandes" },
          ]}
        />
        <ElectricityCitiesEditor
          form={form}
          readOnly={readOnly}
          onChange={(next) => {
            setSaved(false);
            setForm({ ...form, ...next });
          }}
        />
      </Section>

      <Section n={5} title="Rémunération de l’agent" help="Ce que l’agent gagne pour chaque commande achetée.">
        <SelectInput
          value={form.agentPayMode}
          disabled={readOnly}
          onChange={(v) => set("agentPayMode", v as ElectricitySettings["agentPayMode"])}
          options={[
            { value: "SALARY", label: "Salaire payé par SENGA hors application (les frais restent à SENGA)" },
            { value: "FEE_SHARE", label: "Part des frais versée sur son portefeuille SENGA à chaque commande" },
          ]}
        />
        {form.agentPayMode === "FEE_SHARE" ? numField("agentSharePercent", "Part des frais pour l’agent", "%") : null}
      </Section>

      <Section n={6} title="Argent pour acheter au guichet" help="Le point de caisse du jour apparaît en haut de la page des commandes.">
        <SelectInput
          value={form.cashFloatMode}
          disabled={readOnly}
          onChange={(v) => set("cashFloatMode", v as ElectricitySettings["cashFloatMode"])}
          options={[
            { value: "ADVANCE", label: "SENGA donne une avance de caisse à l’agent" },
            { value: "REIMBURSE", label: "L’agent avance l’argent, SENGA le rembourse" },
          ]}
        />
        {form.cashFloatMode === "ADVANCE" ? numField("dailyAdvanceCdf", "Avance confiée chaque jour", "FC") : null}
      </Section>

      <Section
        n={7}
        title="Recharge par SENGA (compte revendeur Enka)"
        help="À activer seulement quand l’accord avec Enka est signé. Désactivé : rien ne change, les agents achètent au guichet."
      >
        <label className="flex items-center gap-3">
          <input
            type="checkbox"
            className="h-5 w-5"
            checked={form.resellerEnabled}
            disabled={readOnly}
            onChange={(e) => set("resellerEnabled", e.target.checked)}
          />
          <span>
            <span className="font-semibold">Activer la recharge depuis le solde SENGA chez Enka</span>
            <span className="block text-sm text-gray-500">
              Chaque code généré pour un client est déduit du solde. Si le solde ne suffit pas, l’agent repasse au guichet.
            </span>
          </span>
        </label>
        <FieldLabel>Comment le code est généré</FieldLabel>
        <SelectInput
          value={form.resellerMode}
          disabled={readOnly}
          onChange={(v) => set("resellerMode", v as ElectricitySettings["resellerMode"])}
          options={[
            { value: "PORTAL", label: "L’agent génère le code sur le portail revendeur Enka" },
            { value: "API", label: "Automatique : le code est demandé à Enka sans agent" },
          ]}
        />
        {form.resellerMode === "API" ? (
          <p className={`text-sm ${vendorConnected ? "text-emerald-700" : "text-amber-700"}`}>
            {vendorConnected
              ? "Connexion Enka branchée : les commandes payées reçoivent leur code automatiquement."
              : "Connexion Enka pas encore branchée (il faut la documentation technique d’Enka). En attendant, les commandes restent traitées par les agents."}
          </p>
        ) : null}
        {numField("resellerLowThresholdCdf", "Alerte quand le solde passe sous", "FC")}
        <Link href="/courant-enka/solde" className="text-sm text-[#6C63FF] hover:underline">
          Voir le solde et enregistrer un achat de crédit
        </Link>
      </Section>

      {error ? <ErrorBanner message={error} /> : null}
      {!readOnly ? (
        <div className="flex items-center gap-3">
          <BtnPrimary onClick={() => void save()} disabled={saving}>
            {saving ? "Enregistrement…" : "Enregistrer"}
          </BtnPrimary>
          {saved ? <span className="text-sm text-emerald-700">Réglages enregistrés.</span> : null}
        </div>
      ) : null}
    </div>
  );
}
