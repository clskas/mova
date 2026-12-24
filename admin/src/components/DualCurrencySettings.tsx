"use client";

import { useState } from "react";
import { updateClientAppsConfig, type ClientAppId, type ClientAppsConfig, type CurrencyConfig } from "@/lib/api";

const DEFAULTS: CurrencyConfig = {
  usdToCdfRate: 0,
  dualCurrency: { senga: false, senga_driver: false, resto: false, location: false },
};

type PayInUsd = NonNullable<CurrencyConfig["payInUsd"]>;
const PAY_OFF: PayInUsd = { senga: false, senga_driver: false };

const PAY_APPS: Array<{ id: keyof PayInUsd; label: string; hint: string }> = [
  {
    id: "senga",
    label: "SENGA (clients) : payer ou recharger en dollars",
    hint: "Le client choisit FC ou $ pour payer une course ou un service par Mobile Money, et pour recharger son wallet.",
  },
  {
    id: "senga_driver",
    label: "SENGA Driver : recharger en dollars",
    hint: "Le chauffeur ou livreur choisit FC ou $ pour recharger son wallet.",
  },
];

const APPS: Array<{ id: ClientAppId; label: string; hint: string }> = [
  { id: "senga", label: "Application SENGA (clients)", hint: "Les prix en dollars s’affichent à côté des FC (ex. 5 $ ≈ 14 000 FC)." },
  { id: "senga_driver", label: "Application SENGA Driver", hint: "Les livreurs voient aussi le montant en dollars des articles." },
  { id: "resto", label: "Portail restaurants et commerces", hint: "Les commerces peuvent saisir le prix d’un article en FC ou en $." },
  { id: "location", label: "Portail loueurs", hint: "Montants affichés aussi en dollars." },
];

function fmtCdf(n: number): string {
  return `${Math.round(n).toLocaleString("fr-FR")} FC`;
}

/**
 * Super admin: dual currency FC + US dollar, per app, and the dollar rate. Off by default:
 * the apps show only FC. A second group of switches lets the customer choose to pay by
 * Mobile Money, or top up the wallet, in dollars; the wallet itself stays in FC.
 */
export function DualCurrencySettings({
  config,
  readOnly,
  onSaved,
}: {
  config: ClientAppsConfig;
  readOnly: boolean;
  onSaved: (next: ClientAppsConfig) => void;
}) {
  const initial: CurrencyConfig = {
    usdToCdfRate: config.currency?.usdToCdfRate ?? 0,
    dualCurrency: { ...DEFAULTS.dualCurrency, ...(config.currency?.dualCurrency ?? {}) },
  };
  const [rate, setRate] = useState(initial.usdToCdfRate > 0 ? String(initial.usdToCdfRate) : "");
  const [flags, setFlags] = useState<Record<ClientAppId, boolean>>(initial.dualCurrency);
  const [pay, setPay] = useState<PayInUsd>({ ...PAY_OFF, ...(config.currency?.payInUsd ?? {}) });
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  const rateNum = Number(rate.replace(",", ".").replace(/\s/g, ""));
  const rateOk = rate.trim() === "" || (Number.isFinite(rateNum) && rateNum > 0 && rateNum <= 100000);
  const anyOn = [...Object.values(flags), ...Object.values(pay)].some(Boolean);

  async function save() {
    setMessage(null);
    const usdToCdfRate = rate.trim() === "" ? 0 : rateNum;
    if (!rateOk) {
      setMessage("Taux invalide : saisissez le nombre de FC pour 1 $ (ex. 2800).");
      return;
    }
    if (anyOn && usdToCdfRate <= 0) {
      setMessage("Saisissez le taux du dollar avant d’activer la double monnaie.");
      return;
    }
    setSaving(true);
    try {
      const next = await updateClientAppsConfig({ currency: { usdToCdfRate, dualCurrency: flags, payInUsd: pay } });
      const c = next.currency ?? DEFAULTS;
      setRate(c.usdToCdfRate > 0 ? String(c.usdToCdfRate) : "");
      setFlags({ ...DEFAULTS.dualCurrency, ...c.dualCurrency });
      setPay({ ...PAY_OFF, ...(c.payInUsd ?? {}) });
      onSaved(next);
      setMessage("Double monnaie enregistrée.");
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "Enregistrement impossible");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="rounded-lg border border-slate-200 bg-white px-4 py-3 space-y-3" data-testid="dual-currency-settings">
      <div>
        <p className="text-sm font-medium text-slate-800">Double monnaie (FC et dollar américain)</p>
        <p className="text-xs text-slate-500 mt-1">
          Coupée par défaut : les applications n’affichent que les FC. Activée pour une application, elle affiche aussi
          les montants en dollars, au taux ci-dessous. Afficher les dollars ne change pas la monnaie de paiement : elle se
          règle plus bas. Le taux appliqué est gardé sur chaque opération.
        </p>
      </div>
      <label className="block text-sm">
        <span className="text-slate-700">Taux du dollar : FC pour 1 $</span>
        <input
          type="text"
          inputMode="decimal"
          data-testid="usd-rate-input"
          className="mt-1 block w-48 rounded border border-slate-300 px-2 py-1 text-sm"
          placeholder="ex. 2800"
          value={rate}
          disabled={readOnly || saving}
          onChange={(e) => setRate(e.target.value)}
        />
        {rateOk && rateNum > 0 && (
          <span className="text-xs text-slate-500">
            Exemple : 5 $ = {fmtCdf(Math.ceil(5 * rateNum))}
          </span>
        )}
      </label>
      <div className="space-y-2">
        {APPS.map((app) => (
          <label key={app.id} className="flex items-start gap-3 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              data-testid={`dual-currency-${app.id}`}
              checked={flags[app.id] === true}
              disabled={readOnly || saving}
              onChange={(e) => setFlags({ ...flags, [app.id]: e.target.checked })}
            />
            <span>
              <span className="text-slate-800">{app.label}</span>
              <span className="block text-xs text-slate-500">{app.hint}</span>
            </span>
          </label>
        ))}
      </div>
      <div className="space-y-2 border-t border-slate-200 pt-3" data-testid="pay-in-usd-settings">
        <p className="text-sm font-medium text-slate-800">Choix de la monnaie de paiement (FC ou dollar)</p>
        <p className="text-xs text-slate-500">
          Coupé par défaut : tout se paie en FC. Activé, le client peut payer en dollars par Mobile Money, à partir de 1 $.
          Le wallet reste en FC : une recharge en dollars est convertie au taux ci-dessus. Les dollars reçus arrivent sur
          le solde USD de SerdiPay, alors que les chauffeurs, partenaires et retraits sont payés en FC. Gardez le taux à
          jour : un taux au-dessus du marché fait perdre de l’argent à SENGA.
        </p>
        {PAY_APPS.map((app) => (
          <label key={app.id} className="flex items-start gap-3 text-sm">
            <input
              type="checkbox"
              className="mt-1"
              data-testid={`pay-in-usd-${app.id}`}
              checked={pay[app.id]}
              disabled={readOnly || saving}
              onChange={(e) => setPay({ ...pay, [app.id]: e.target.checked })}
            />
            <span>
              <span className="text-slate-800">{app.label}</span>
              <span className="block text-xs text-slate-500">{app.hint}</span>
            </span>
          </label>
        ))}
      </div>
      {readOnly ? (
        <p className="text-xs text-amber-700">Réservé au super administrateur.</p>
      ) : (
        <button
          type="button"
          data-testid="dual-currency-save"
          className="rounded-lg bg-[#6C63FF] px-4 py-2 text-sm font-medium text-white disabled:opacity-60"
          disabled={saving}
          onClick={save}
        >
          {saving ? "Enregistrement…" : "Enregistrer"}
        </button>
      )}
      {message && <p className="text-xs text-slate-600">{message}</p>}
    </div>
  );
}
