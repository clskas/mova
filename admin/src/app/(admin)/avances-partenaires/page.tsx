"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useAdmin } from "@/components/AdminProvider";
import { AuthenticatedMedia } from "@/components/AuthenticatedMedia";
import { BtnPrimary, Card, ErrorBanner, FieldLabel, LoadingState, PageHeader, SelectInput, TextInput } from "@/components/ui";
import { formatCdf } from "@/lib/api";
import { fetchVendorStatement, type VendorStatement } from "@/lib/electricity";
import {
  DEPOSIT_METHODS,
  ENTRY_LABEL,
  adjustAdvance,
  currentKinshasaMonth,
  depositAdvance,
  fetchAdvancePartners,
  fetchPartnerAdvance,
  fetchPartnerAdvances,
  newRequestId,
  savePartnerAdvanceSettings,
  uploadAdvanceReceipt,
  withdrawAdvance,
  type PartnerAdvanceAccount,
  type PartnerAdvanceEntry,
  type PartnerAdvanceMonth,
} from "@/lib/partner-advances";

type Totals = { balanceCdf: number; owedToPartnersCdf: number; lowCount: number; disputedCount?: number };

function toAmount(v: string) {
  return Math.round(Number(v.replace(/\s/g, "").replace(",", ".")));
}

export default function PartnerAdvancesPage() {
  const { canAccess } = useAdmin();
  const canManage = canAccess("avances-partenaires-gestion");
  const canSeeEnka = canAccess("courant-enka-solde");
  const [enka, setEnka] = useState<VendorStatement | null>(null);
  const [accounts, setAccounts] = useState<PartnerAdvanceAccount[] | null>(null);
  const [totals, setTotals] = useState<Totals | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);

  const load = useCallback(async () => {
    try {
      setError(null);
      const data = await fetchPartnerAdvances();
      setAccounts(data.accounts);
      setTotals(data.totals);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Chargement impossible.");
    }
    // Enka (Sombela nga Courant) : crédit revendeur acheté d'avance par SENGA, suivi à part.
    if (canSeeEnka) {
      fetchVendorStatement(currentKinshasaMonth())
        .then(setEnka)
        .catch(() => setEnka(null));
    }
  }, [canSeeEnka]);

  useEffect(() => {
    load();
    const p = new URLSearchParams(window.location.search).get("p");
    if (p) setSelected(p);
  }, [load]);

  function select(id: string | null) {
    setSelected(id);
    const url = new URL(window.location.href);
    if (id) url.searchParams.set("p", id);
    else url.searchParams.delete("p");
    window.history.replaceState(null, "", url.toString());
  }

  return (
    <div className="space-y-5">
      <PageHeader
        title="Avances chez les partenaires"
        subtitle="Argent déposé par SENGA chez un partenaire pour acheter les produits des commandes. Chaque commande livrée de ce partenaire est déduite du solde au lieu de lui être versée."
        action={canManage ? <BtnPrimary onClick={() => setOpening(true)}>Ouvrir une avance</BtnPrimary> : undefined}
      />
      {error && <ErrorBanner message={error} onRetry={load} />}

      {totals && (
        <div className="grid gap-3 sm:grid-cols-3">
          <Stat
            label={enka ? "Argent SENGA chez les partenaires (Enka compris)" : "Argent SENGA chez les partenaires"}
            value={formatCdf(totals.balanceCdf + Math.max(enka?.balanceCdf ?? 0, 0))}
          />
          <Stat
            label="SENGA doit aux partenaires (avance dépassée)"
            value={formatCdf(totals.owedToPartnersCdf + Math.max(-(enka?.balanceCdf ?? 0), 0))}
            warn={totals.owedToPartnersCdf > 0 || (enka?.balanceCdf ?? 0) < 0}
          />
          <Stat
            label="Soldes sous le seuil d’alerte"
            value={String(totals.lowCount + (enka?.low ? 1 : 0))}
            warn={totals.lowCount > 0 || !!enka?.low}
          />
          {(totals.disputedCount ?? 0) > 0 && (
            <Stat label="Dépôts contestés par un partenaire" value={String(totals.disputedCount)} warn />
          )}
        </div>
      )}

      {opening && (
        <OpenAdvance
          existing={new Set((accounts ?? []).map((a) => a.restaurantId))}
          onClose={() => setOpening(false)}
          onOpened={(id) => {
            setOpening(false);
            load();
            select(id);
          }}
        />
      )}

      {enka && <EnkaAdvance enka={enka} />}

      {!accounts ? (
        <LoadingState />
      ) : accounts.length === 0 ? (
        <Card className="p-6 text-sm text-gray-500 text-center">
          Aucune avance pour le moment. {canManage ? "Cliquez sur « Ouvrir une avance » pour commencer." : ""}
        </Card>
      ) : (
        <Card className="overflow-hidden">
          <ul className="divide-y divide-gray-100">
            {accounts.map((a) => (
              <li key={a.restaurantId}>
                <button
                  type="button"
                  onClick={() => select(selected === a.restaurantId ? null : a.restaurantId)}
                  className={`w-full text-left px-4 py-3 flex items-center justify-between gap-4 hover:bg-gray-50 ${selected === a.restaurantId ? "bg-indigo-50/60" : ""}`}
                >
                  <div className="min-w-0">
                    <p className="font-medium text-[#1A1A2E] truncate">{a.restaurantName}</p>
                    <p className="text-xs text-gray-500">
                      {a.enabled ? "Avance active" : "Avance arrêtée"} · alerte sous {formatCdf(a.lowThresholdCdf)}
                      {a.negativeLimitCdf > 0 ? ` · négatif permis jusqu’à ${formatCdf(a.negativeLimitCdf)}` : ""}
                    </p>
                  </div>
                  <div className="text-right shrink-0">
                    <p className={`font-semibold ${a.balanceCdf < 0 ? "text-red-700" : a.low ? "text-amber-700" : "text-[#1A1A2E]"}`}>
                      {formatCdf(a.balanceCdf)}
                    </p>
                    {a.enabled && a.low && <p className="text-xs text-amber-700">Solde bas — prévoir un dépôt</p>}
                    {(a.disputedDeposits ?? 0) > 0 && (
                      <p className="text-xs text-red-700">{a.disputedDeposits} dépôt(s) contesté(s) par le partenaire</p>
                    )}
                    {(a.unconfirmedDeposits ?? 0) > 0 && (
                      <p className="text-xs text-gray-500">{a.unconfirmedDeposits} dépôt(s) pas encore confirmé(s)</p>
                    )}
                  </div>
                </button>
                {selected === a.restaurantId && <AdvanceDetail restaurantId={a.restaurantId} canManage={canManage} onChanged={load} />}
              </li>
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}

/** Enka : SENGA achète d’avance du crédit courant ; chaque code envoyé à un client est déduit. */
function EnkaAdvance({ enka }: { enka: VendorStatement }) {
  return (
    <Card className="overflow-hidden">
      <Link href="/courant-enka/solde" className="px-4 py-3 flex items-center justify-between gap-4 hover:bg-gray-50">
        <div className="min-w-0">
          <p className="font-medium text-[#1A1A2E] truncate">Enka — Sombela nga Courant</p>
          <p className="text-xs text-gray-500">
            Crédit courant acheté d’avance par SENGA · alerte sous {formatCdf(enka.lowThresholdCdf)}
            {enka.month ? ` · ce mois : ${formatCdf(enka.month.inCdf)} achetés, ${enka.month.salesCount} recharges clients` : ""}
          </p>
        </div>
        <div className="text-right shrink-0">
          <p className={`font-semibold ${enka.balanceCdf < 0 ? "text-red-700" : enka.low ? "text-amber-700" : "text-[#1A1A2E]"}`}>
            {formatCdf(enka.balanceCdf)}
          </p>
          {enka.low && <p className="text-xs text-amber-700">Solde bas — racheter du crédit</p>}
          <p className="text-xs text-[#6C63FF]">Voir le relevé →</p>
        </div>
      </Link>
    </Card>
  );
}

function Stat({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <Card className="p-4">
      <p className="text-xs text-gray-500">{label}</p>
      <p className={`text-xl font-bold mt-1 ${warn ? "text-amber-700" : "text-[#1A1A2E]"}`}>{value}</p>
    </Card>
  );
}

function OpenAdvance({ existing, onClose, onOpened }: { existing: Set<string>; onClose: () => void; onOpened: (id: string) => void }) {
  const [partners, setPartners] = useState<{ id: string; name: string }[] | null>(null);
  const [partnerId, setPartnerId] = useState("");
  const [low, setLow] = useState("50000");
  const [negative, setNegative] = useState("0");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchAdvancePartners()
      .then((rows) => setPartners(rows.filter((r) => !existing.has(r.id))))
      .catch((e) => setError(e instanceof Error ? e.message : "Liste des partenaires indisponible."));
  }, [existing]);

  async function submit() {
    const p = partners?.find((x) => x.id === partnerId);
    if (!p) return setError("Choisissez un partenaire.");
    setBusy(true);
    setError(null);
    try {
      await savePartnerAdvanceSettings(p.id, {
        restaurantName: p.name,
        enabled: true,
        lowThresholdCdf: toAmount(low) || 0,
        negativeLimitCdf: toAmount(negative) || 0,
      });
      onOpened(p.id);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Enregistrement impossible.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="p-5 space-y-4">
      <h2 className="font-semibold text-[#1A1A2E]">Ouvrir une avance chez un partenaire</h2>
      {error && <ErrorBanner message={error} />}
      <div className="grid gap-3 sm:grid-cols-3">
        <label>
          <FieldLabel>Partenaire</FieldLabel>
          <SelectInput
            value={partnerId}
            onChange={setPartnerId}
            options={[{ value: "", label: partners ? "— Choisir —" : "Chargement…" }, ...(partners ?? []).map((p) => ({ value: p.id, label: p.name }))]}
          />
        </label>
        <label>
          <FieldLabel>Alerte quand le solde passe sous (FC)</FieldLabel>
          <TextInput value={low} onChange={setLow} inputMode="numeric" />
        </label>
        <label>
          <FieldLabel>Solde négatif permis jusqu’à (FC)</FieldLabel>
          <TextInput value={negative} onChange={setNegative} inputMode="numeric" />
        </label>
      </div>
      <p className="text-xs text-gray-500">
        Négatif permis : si l’avance ne suffit pas, la commande est quand même payée sur l’avance jusqu’à cette limite (SENGA doit
        alors la différence au partenaire). Au-delà, la commande est versée au partenaire de la façon normale.
      </p>
      <div className="flex gap-2">
        <BtnPrimary onClick={submit} disabled={busy}>
          {busy ? "Enregistrement…" : "Ouvrir l’avance"}
        </BtnPrimary>
        <button type="button" onClick={onClose} className="px-4 py-2 rounded-xl border text-sm">
          Annuler
        </button>
      </div>
    </Card>
  );
}

type Action = "deposit" | "withdraw" | "adjust" | "settings" | null;

function AdvanceDetail({ restaurantId, canManage, onChanged }: { restaurantId: string; canManage: boolean; onChanged: () => void }) {
  const [month, setMonth] = useState(currentKinshasaMonth());
  const [account, setAccount] = useState<PartnerAdvanceAccount | null>(null);
  const [summary, setSummary] = useState<PartnerAdvanceMonth | null>(null);
  const [entries, setEntries] = useState<PartnerAdvanceEntry[] | null>(null);
  const [action, setAction] = useState<Action>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setError(null);
      const d = await fetchPartnerAdvance(restaurantId, month);
      setAccount(d.account);
      setSummary(d.month);
      setEntries(d.entries);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Chargement impossible.");
    }
  }, [restaurantId, month]);

  useEffect(() => {
    load();
  }, [load]);

  function done() {
    setAction(null);
    load();
    onChanged();
  }

  return (
    <div className="px-4 pb-5 pt-2 bg-indigo-50/40 space-y-4 print:bg-white">
      {error && <ErrorBanner message={error} onRetry={load} />}
      {canManage && account && (
        <div className="flex flex-wrap gap-2 print:hidden">
          <ActionBtn active={action === "deposit"} onClick={() => setAction(action === "deposit" ? null : "deposit")}>+ Dépôt d’argent</ActionBtn>
          <ActionBtn active={action === "withdraw"} onClick={() => setAction(action === "withdraw" ? null : "withdraw")}>Argent repris</ActionBtn>
          <ActionBtn active={action === "adjust"} onClick={() => setAction(action === "adjust" ? null : "adjust")}>Corriger le solde</ActionBtn>
          <ActionBtn active={action === "settings"} onClick={() => setAction(action === "settings" ? null : "settings")}>Réglages</ActionBtn>
        </div>
      )}
      {account && action === "deposit" && <MoveForm kind="deposit" account={account} onDone={done} />}
      {account && action === "withdraw" && <MoveForm kind="withdraw" account={account} onDone={done} />}
      {account && action === "adjust" && <MoveForm kind="adjust" account={account} onDone={done} />}
      {account && action === "settings" && <SettingsForm account={account} onDone={done} />}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-medium text-[#1A1A2E]">Relevé du mois {account ? `— ${account.restaurantName}` : ""}</h3>
        <div className="flex items-center gap-2 print:hidden">
          <input
            type="month"
            value={month}
            onChange={(e) => e.target.value && setMonth(e.target.value)}
            className="rounded-lg border border-gray-200 bg-white px-3 py-2 text-sm"
            aria-label="Mois du relevé"
          />
          <button type="button" onClick={() => window.print()} className="px-3 py-2 rounded-xl border bg-white text-sm">
            Imprimer (à faire signer)
          </button>
        </div>
      </div>

      {summary && (
        <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
          <Mini label="Solde début du mois" value={formatCdf(summary.openingCdf)} />
          <Mini label="Entrées (dépôts, corrections +)" value={`+${formatCdf(summary.inCdf)}`} />
          <Mini label="Sorties (commandes, retraits)" value={`−${formatCdf(summary.outCdf)}`} />
          <Mini label="Solde fin du mois" value={formatCdf(summary.closingCdf)} />
        </div>
      )}

      {!entries ? (
        <LoadingState />
      ) : entries.length === 0 ? (
        <p className="text-sm text-gray-500">Aucun mouvement ce mois-ci.</p>
      ) : (
        <ul className="divide-y divide-gray-100 rounded-xl border border-gray-100 bg-white">
          {entries.map((e) => (
            <li key={e.id} className="px-4 py-3 flex items-start justify-between gap-4">
              <div className="min-w-0">
                <p className="text-sm font-medium text-[#1A1A2E]">
                  {ENTRY_LABEL[e.kind] ?? e.kind}
                  {e.method ? ` · ${DEPOSIT_METHODS.find((m) => m.value === e.method)?.label ?? e.method}` : ""}
                </p>
                <p className="text-xs text-gray-500">
                  {new Date(e.createdAt).toLocaleString("fr-CD")}
                  {e.createdByName ? ` · par ${e.createdByName}` : ""}
                  {e.deliveryId ? ` · commande ${e.deliveryId.slice(0, 8)}` : ""}
                </p>
                {e.note && <p className="text-xs text-gray-700 mt-0.5">{e.note}</p>}
                {e.kind === "DEPOSIT" && e.partnerStatus && (
                  <p
                    className={`text-xs mt-0.5 ${
                      e.partnerStatus === "CONFIRMED"
                        ? "text-green-700"
                        : e.partnerStatus === "DISPUTED"
                          ? "text-red-700 font-medium"
                          : "text-amber-700"
                    }`}
                  >
                    {e.partnerStatus === "CONFIRMED"
                      ? `Reçu confirmé par le partenaire${e.partnerRespondedAt ? ` le ${new Date(e.partnerRespondedAt).toLocaleString("fr-CD")}` : ""}`
                      : e.partnerStatus === "DISPUTED"
                        ? `Contesté par le partenaire : ${e.partnerResponseNote ?? "sans motif"}`
                        : "En attente de confirmation du partenaire"}
                  </p>
                )}
                {e.receiptUrl && (
                  <details className="mt-1 print:hidden">
                    <summary className="text-xs text-[#6C63FF] cursor-pointer">Voir le reçu</summary>
                    <AuthenticatedMedia url={e.receiptUrl} alt="Reçu signé" className="mt-2 max-h-80 rounded-lg border" />
                  </details>
                )}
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
    </div>
  );
}

function ActionBtn({ children, active, onClick }: { children: React.ReactNode; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`min-h-11 px-4 rounded-xl border text-sm ${active ? "bg-[#6C63FF] text-white border-[#6C63FF]" : "bg-white"}`}
    >
      {children}
    </button>
  );
}

function Mini({ label, value }: { label: string; value: string }) {
  return (
    <div className="rounded-xl bg-white border border-gray-100 p-3">
      <p className="text-xs text-gray-500">{label}</p>
      <p className="font-semibold text-[#1A1A2E] mt-0.5">{value}</p>
    </div>
  );
}

function MoveForm({ kind, account, onDone }: { kind: "deposit" | "withdraw" | "adjust"; account: PartnerAdvanceAccount; onDone: () => void }) {
  const [amount, setAmount] = useState("");
  const [sign, setSign] = useState<"+" | "-">("+");
  const [method, setMethod] = useState("CASH");
  const [note, setNote] = useState("");
  const [deliveryId, setDeliveryId] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requestId] = useState(newRequestId);

  const title =
    kind === "deposit"
      ? `Dépôt d’argent chez ${account.restaurantName}`
      : kind === "withdraw"
        ? `Argent repris chez ${account.restaurantName}`
        : `Corriger le solde de ${account.restaurantName}`;

  async function submit() {
    const n = toAmount(amount);
    if (!Number.isFinite(n) || n <= 0) return setError("Montant invalide.");
    if (kind === "adjust" && note.trim().length < 3) return setError("Indiquez le motif de la correction.");
    const label = kind === "adjust" ? `${sign === "+" ? "ajouter" : "retirer"} ${formatCdf(n)}` : formatCdf(n);
    if (!window.confirm(`Confirmer : ${title.toLowerCase()} — ${label} ?`)) return;
    setBusy(true);
    setError(null);
    try {
      const receiptUrl = file ? await uploadAdvanceReceipt(file) : undefined;
      if (kind === "deposit") await depositAdvance(account.restaurantId, { amountCdf: n, method, note: note.trim() || undefined, receiptUrl, requestId });
      else if (kind === "withdraw") await withdrawAdvance(account.restaurantId, { amountCdf: n, note: note.trim() || undefined, receiptUrl, requestId });
      else
        await adjustAdvance(account.restaurantId, {
          amountCdf: sign === "+" ? n : -n,
          note: note.trim(),
          deliveryId: deliveryId.trim() || undefined,
          requestId,
        });
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Enregistrement impossible.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="p-4 space-y-3 print:hidden">
      <h4 className="font-medium text-[#1A1A2E]">{title}</h4>
      {error && <ErrorBanner message={error} />}
      <div className="grid gap-3 sm:grid-cols-3">
        {kind === "adjust" && (
          <label>
            <FieldLabel>Sens</FieldLabel>
            <SelectInput
              value={sign}
              onChange={(v) => setSign(v as "+" | "-")}
              options={[
                { value: "+", label: "Ajouter au solde (+)" },
                { value: "-", label: "Retirer du solde (−)" },
              ]}
            />
          </label>
        )}
        <label>
          <FieldLabel>Montant (FC)</FieldLabel>
          <TextInput value={amount} onChange={setAmount} inputMode="numeric" placeholder="Ex. 200000" />
        </label>
        {kind === "deposit" && (
          <label>
            <FieldLabel>Mode de dépôt</FieldLabel>
            <SelectInput value={method} onChange={setMethod} options={DEPOSIT_METHODS} />
          </label>
        )}
        {kind === "adjust" && (
          <label>
            <FieldLabel>N° de commande (facultatif)</FieldLabel>
            <TextInput value={deliveryId} onChange={setDeliveryId} placeholder="Ex. commande annulée" />
          </label>
        )}
        <label className="sm:col-span-2">
          <FieldLabel>{kind === "adjust" ? "Motif (obligatoire)" : "Note (facultatif)"}</FieldLabel>
          <TextInput value={note} onChange={setNote} maxLength={500} placeholder={kind === "adjust" ? "Ex. commande annulée, produit rendu" : "Ex. remis au gérant"} />
        </label>
        {kind !== "adjust" && (
          <label>
            <FieldLabel>Photo du reçu signé</FieldLabel>
            <input type="file" accept="image/*" capture="environment" onChange={(e) => setFile(e.target.files?.[0] ?? null)} className="text-sm" />
          </label>
        )}
      </div>
      {kind === "withdraw" && <p className="text-xs text-gray-500">Solde disponible : {formatCdf(Math.max(0, account.balanceCdf))}</p>}
      <BtnPrimary onClick={submit} disabled={busy}>
        {busy ? "Enregistrement…" : "Enregistrer"}
      </BtnPrimary>
    </Card>
  );
}

function SettingsForm({ account, onDone }: { account: PartnerAdvanceAccount; onDone: () => void }) {
  const [enabled, setEnabled] = useState(account.enabled);
  const [low, setLow] = useState(String(account.lowThresholdCdf));
  const [negative, setNegative] = useState(String(account.negativeLimitCdf));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    setBusy(true);
    setError(null);
    try {
      await savePartnerAdvanceSettings(account.restaurantId, {
        enabled,
        lowThresholdCdf: toAmount(low) || 0,
        negativeLimitCdf: toAmount(negative) || 0,
      });
      onDone();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Enregistrement impossible.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card className="p-4 space-y-3 print:hidden">
      <h4 className="font-medium text-[#1A1A2E]">Réglages de l’avance</h4>
      {error && <ErrorBanner message={error} />}
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
        Payer les commandes de ce partenaire avec l’avance
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <label>
          <FieldLabel>Alerte quand le solde passe sous (FC)</FieldLabel>
          <TextInput value={low} onChange={setLow} inputMode="numeric" />
        </label>
        <label>
          <FieldLabel>Solde négatif permis jusqu’à (FC)</FieldLabel>
          <TextInput value={negative} onChange={setNegative} inputMode="numeric" />
        </label>
      </div>
      <BtnPrimary onClick={submit} disabled={busy}>
        {busy ? "Enregistrement…" : "Enregistrer"}
      </BtnPrimary>
    </Card>
  );
}
