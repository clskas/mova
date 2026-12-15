"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useAdmin } from "@/components/AdminProvider";
import { AuthenticatedMedia } from "@/components/AuthenticatedMedia";
import { BtnPrimary, Card, ErrorBanner, FieldLabel, LoadingState, PageHeader, TextInput } from "@/components/ui";
import { formatCdf } from "@/lib/api";
import {
  VENDOR_ENTRY_LABEL,
  fetchVendorStatement,
  recordVendorAdjust,
  recordVendorTopup,
  uploadElectricityReceipt,
  type VendorStatement,
} from "@/lib/electricity";
import { currentKinshasaMonth, newRequestId } from "@/lib/partner-advances";

function parseAmount(v: string) {
  const n = Number(String(v).replace(/\s/g, "").replace(",", "."));
  return Number.isFinite(n) ? Math.round(n) : NaN;
}

function formatDate(iso: string) {
  return new Date(iso).toLocaleString("fr-FR", { dateStyle: "short", timeStyle: "short" });
}

/** Solde virtuel de SENGA chez Enka : achats de crédit revendeur, recharges clients, corrections. */
export default function SoldeEnkaPage() {
  const { canAccess } = useAdmin();
  const canManage = canAccess("courant-enka-solde");
  const [month, setMonth] = useState(currentKinshasaMonth());
  const [data, setData] = useState<VendorStatement | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await fetchVendorStatement(month));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Chargement impossible");
    }
  }, [month]);

  useEffect(() => {
    void load();
  }, [load]);

  if (!data) return error ? <ErrorBanner message={error} onRetry={() => void load()} /> : <LoadingState message="Chargement du solde…" />;

  return (
    <div className="space-y-4 max-w-4xl">
      <PageHeader
        title="Solde SENGA chez Enka"
        subtitle="Crédit revendeur acheté à Enka. Chaque code généré pour un client depuis ce compte est déduit ici."
        action={
          <Link href="/courant-enka/reglages" className="text-sm text-[#6C63FF] hover:underline print:hidden">
            Réglages
          </Link>
        }
      />

      {!data.resellerEnabled ? (
        <div className="rounded-xl bg-gray-100 px-4 py-3 text-sm text-gray-700 print:hidden">
          La recharge par SENGA est désactivée (Réglages → section 7). Vous pouvez déjà enregistrer le crédit acheté ; les
          agents continuent d’acheter au guichet tant qu’elle n’est pas activée.
        </div>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-3">
        <Card className={`p-4 ${data.low ? "border-amber-300 bg-amber-50" : ""}`}>
          <div className="text-xs text-gray-500">Solde actuel</div>
          <div className={`text-2xl font-bold ${data.balanceCdf < 0 ? "text-red-600" : ""}`}>{formatCdf(data.balanceCdf)}</div>
          {data.low ? <div className="text-xs text-amber-800">Sous le seuil d’alerte ({formatCdf(data.lowThresholdCdf)})</div> : null}
          {data.balanceCdf < 0 ? (
            <div className="text-xs text-red-700">Négatif : comparez avec le relevé Enka et faites une correction.</div>
          ) : null}
        </Card>
        <Card className="p-4">
          <div className="text-xs text-gray-500">Mode</div>
          <div className="font-semibold">
            {data.resellerMode === "API" ? "Automatique" : "Portail revendeur (agent)"}
          </div>
          {data.resellerMode === "API" && !data.autoConnected ? (
            <div className="text-xs text-amber-700">Connexion Enka pas encore branchée</div>
          ) : null}
        </Card>
        {data.month ? (
          <Card className="p-4">
            <div className="text-xs text-gray-500">Mois {data.month.key}</div>
            <div className="text-sm">
              Début {formatCdf(data.month.openingCdf)} · Entrées {formatCdf(data.month.inCdf)}
              <br />
              Sorties {formatCdf(data.month.outCdf)} ({data.month.salesCount} recharges) · Fin{" "}
              {formatCdf(data.month.closingCdf)}
            </div>
          </Card>
        ) : null}
      </div>

      {canManage ? (
        <div className="grid gap-3 md:grid-cols-2 print:hidden">
          <TopupForm onDone={load} />
          <AdjustForm onDone={load} />
        </div>
      ) : null}

      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap items-center gap-2">
          <h2 className="font-semibold flex-1">Historique</h2>
          <input
            type="month"
            value={month}
            onChange={(e) => setMonth(e.target.value || currentKinshasaMonth())}
            className="rounded-xl border px-3 py-2 text-sm print:hidden"
          />
          <button type="button" onClick={() => window.print()} className="px-3 py-2 rounded-xl border bg-white text-sm print:hidden">
            Imprimer le relevé
          </button>
        </div>
        {data.entries.length === 0 ? (
          <p className="text-sm text-gray-500">Aucun mouvement ce mois-ci.</p>
        ) : (
          <ul className="divide-y">
            {data.entries.map((e) => (
              <li key={e.id} className="py-2 text-sm">
                <div className="flex flex-wrap items-baseline gap-2">
                  <span className="font-medium">{VENDOR_ENTRY_LABEL[e.kind]}</span>
                  <span className={e.amountCdf >= 0 ? "text-emerald-700" : "text-red-600"}>
                    {e.amountCdf >= 0 ? "+" : "−"}
                    {formatCdf(Math.abs(e.amountCdf))}
                  </span>
                  <span className="text-gray-500">→ solde {formatCdf(e.balanceAfterCdf)}</span>
                  <span className="ml-auto text-xs text-gray-400">{formatDate(e.createdAt)}</span>
                </div>
                <div className="text-xs text-gray-500">
                  {[e.note, e.createdByName ? `par ${e.createdByName}` : null].filter(Boolean).join(" · ")}
                </div>
                {e.receiptUrl ? (
                  <AuthenticatedMedia url={e.receiptUrl} alt="Reçu Enka" className="mt-2 max-h-60 rounded-lg border" />
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </Card>
    </div>
  );
}

function TopupForm({ onDone }: { onDone: () => Promise<void> }) {
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [requestId, setRequestId] = useState(newRequestId());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const submit = async () => {
    const amountCdf = parseAmount(amount);
    if (!(amountCdf > 0)) return setError("Indiquez le montant de crédit acheté.");
    setSaving(true);
    setError(null);
    setOk(null);
    try {
      const receiptUrl = file ? await uploadElectricityReceipt(file) : undefined;
      const res = await recordVendorTopup({ amountCdf, note: note.trim() || undefined, receiptUrl, requestId });
      setOk(res.duplicate ? "Déjà enregistré." : `Enregistré. Nouveau solde : ${formatCdf(res.balanceCdf)}.`);
      setAmount("");
      setNote("");
      setFile(null);
      setRequestId(newRequestId());
      await onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Enregistrement impossible");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="p-4 space-y-3">
      <h2 className="font-semibold">Achat de crédit chez Enka</h2>
      <label className="block">
        <FieldLabel>Montant acheté</FieldLabel>
        <TextInput value={amount} onChange={setAmount} inputMode="numeric" placeholder="Ex. 1 000 000" />
      </label>
      <label className="block">
        <FieldLabel>Note (référence du reçu Enka…)</FieldLabel>
        <TextInput value={note} onChange={setNote} maxLength={300} />
      </label>
      <label className="block text-sm">
        <FieldLabel>Photo du reçu Enka (conseillé)</FieldLabel>
        <input type="file" accept="image/*" capture="environment" onChange={(e) => setFile(e.target.files?.[0] ?? null)} />
      </label>
      {error ? <ErrorBanner message={error} /> : null}
      {ok ? <p className="text-sm text-emerald-700">{ok}</p> : null}
      <BtnPrimary onClick={() => void submit()} disabled={saving}>
        {saving ? "Enregistrement…" : "Enregistrer l’achat"}
      </BtnPrimary>
    </Card>
  );
}

function AdjustForm({ onDone }: { onDone: () => Promise<void> }) {
  const [amount, setAmount] = useState("");
  const [direction, setDirection] = useState<"+" | "-">("-");
  const [note, setNote] = useState("");
  const [requestId, setRequestId] = useState(newRequestId());
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const submit = async () => {
    const n = parseAmount(amount);
    if (!(n > 0)) return setError("Indiquez le montant de la correction.");
    if (note.trim().length < 3) return setError("Indiquez le motif (ex. écart avec le relevé Enka).");
    setSaving(true);
    setError(null);
    setOk(null);
    try {
      const res = await recordVendorAdjust({ amountCdf: direction === "+" ? n : -n, note: note.trim(), requestId });
      setOk(res.duplicate ? "Déjà enregistrée." : `Correction enregistrée. Nouveau solde : ${formatCdf(res.balanceCdf)}.`);
      setAmount("");
      setNote("");
      setRequestId(newRequestId());
      await onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Enregistrement impossible");
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="p-4 space-y-3">
      <h2 className="font-semibold">Correction du solde</h2>
      <p className="text-xs text-gray-500">Pour coller au relevé Enka. Le motif est obligatoire et reste dans l’historique.</p>
      <div className="flex gap-2">
        {(["+", "-"] as const).map((d) => (
          <button
            key={d}
            type="button"
            onClick={() => setDirection(d)}
            className={`rounded-full border px-4 py-2 text-sm ${direction === d ? "bg-[#6C63FF] text-white border-[#6C63FF]" : "border-gray-200"}`}
          >
            {d === "+" ? "Ajouter" : "Retirer"}
          </button>
        ))}
      </div>
      <label className="block">
        <FieldLabel>Montant</FieldLabel>
        <TextInput value={amount} onChange={setAmount} inputMode="numeric" />
      </label>
      <label className="block">
        <FieldLabel>Motif</FieldLabel>
        <TextInput value={note} onChange={setNote} maxLength={300} />
      </label>
      {error ? <ErrorBanner message={error} /> : null}
      {ok ? <p className="text-sm text-emerald-700">{ok}</p> : null}
      <BtnPrimary onClick={() => void submit()} disabled={saving}>
        {saving ? "Enregistrement…" : "Enregistrer la correction"}
      </BtnPrimary>
    </Card>
  );
}
