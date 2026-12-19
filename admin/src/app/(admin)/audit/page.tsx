"use client";

import { useCallback, useEffect, useState } from "react";
import { fetchAuditActors, fetchAuditLog, type AuditCategory, type AuditEntry } from "@/lib/api";
import { downloadCsv } from "@/lib/export-csv";
import { BtnGhost, Card, EmptyState, ErrorBanner, LoadingState, PageHeader, TextInput } from "@/components/ui";

const PAGE = 50;

const ROLE_LABELS: Record<string, string> = {
  SUPER_ADMIN: "Super admin",
  ADMIN: "Admin",
  SUPPORT: "Support",
  CITY_ADMIN: "Admin ville",
  FINANCE: "Finance",
  CONTENT: "Contenu",
};

const OPERATOR_LABELS: Record<string, string> = {
  MPESA: "M-Pesa",
  AIRTEL_MONEY: "Airtel Money",
  AIRTEL: "Airtel Money",
  ORANGE_MONEY: "Orange Money",
  ORANGE: "Orange Money",
};

/** Libellé clair des actions qui déplacent de l'argent ; les autres gardent la route. */
const ACTION_LABELS: Array<[RegExp, string]> = [
  [/serdipay\/usd-withdraw/, "Retrait en dollars (solde USD SerdiPay)"],
  [/wallet\/:userId\/withdraw/, "Retrait Mobile Money d'un portefeuille"],
  [/:restaurantId\/withdraw/, "Retrait sur l'avance d'un partenaire"],
  [/wallet\/:userId\/adjust/, "Ajustement manuel d'un portefeuille"],
  [/wallet\/:userId\/top-up/, "Recharge d'un portefeuille"],
  [/wallet\/treasury\//, "Opération sur la trésorerie"],
  [/mark-paid/, "Marqué comme payé"],
  [/platform-bonus/, "Bonus SENGA"],
];

function actionLabel(action: string): string {
  return ACTION_LABELS.find(([re]) => re.test(action))?.[1] ?? action;
}

function isWithdraw(action: string) {
  return /withdraw/i.test(action);
}

type Body = Record<string, unknown>;
function bodyOf(r: AuditEntry): Body {
  const m = r.meta as { body?: unknown } | null | undefined;
  return m && typeof m.body === "object" && m.body ? (m.body as Body) : {};
}

/** Montant, opérateur, numéro qui reçoit et motif, lus dans la requête enregistrée. */
function moneyDetails(r: AuditEntry): string[] {
  const b = bodyOf(r);
  const out: string[] = [];
  if (typeof b.amountUsd === "number") out.push(`${b.amountUsd.toLocaleString("fr-FR", { maximumFractionDigits: 2 })} $`);
  if (typeof b.amountCdf === "number") {
    const sign = b.type === "DEBIT" ? "− " : b.type === "CREDIT" ? "+ " : "";
    out.push(`${sign}${Math.round(b.amountCdf).toLocaleString("fr-FR")} FC`);
  }
  if (typeof b.provider === "string") out.push(OPERATOR_LABELS[b.provider.toUpperCase()] ?? b.provider);
  if (typeof b.phone === "string") out.push(`vers ${b.phone}`);
  if (typeof b.description === "string" && b.description.trim()) out.push(`« ${b.description.trim()} »`);
  if (typeof b.reason === "string" && b.reason.trim()) out.push(`« ${b.reason.trim()} »`);
  return out;
}

function kinshasaDay(offsetDays = 0): string {
  return new Date(Date.now() + 3600_000 - offsetDays * 86_400_000).toISOString().slice(0, 10);
}

const PERIODS: Array<{ id: string; label: string; range: () => { from?: string; to?: string } }> = [
  { id: "today", label: "Aujourd'hui", range: () => ({ from: kinshasaDay(), to: kinshasaDay() }) },
  { id: "7d", label: "7 jours", range: () => ({ from: kinshasaDay(6), to: kinshasaDay() }) },
  { id: "30d", label: "30 jours", range: () => ({ from: kinshasaDay(29), to: kinshasaDay() }) },
  { id: "month", label: "Ce mois", range: () => ({ from: `${kinshasaDay().slice(0, 8)}01`, to: kinshasaDay() }) },
  { id: "all", label: "Tout", range: () => ({}) },
];

const CATEGORIES: Array<{ id: AuditCategory | ""; label: string }> = [
  { id: "", label: "Toutes les actions" },
  { id: "withdraw", label: "Retraits d'argent" },
  { id: "money", label: "Mouvements d'argent" },
];

function when(iso: string) {
  return new Date(iso).toLocaleString("fr-FR", {
    timeZone: "Africa/Kinshasa",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export default function AuditPage() {
  const [rows, setRows] = useState<AuditEntry[]>([]);
  const [total, setTotal] = useState(0);
  const [skip, setSkip] = useState(0);
  const [category, setCategory] = useState<AuditCategory | "">("");
  const [period, setPeriod] = useState("30d");
  const [range, setRange] = useState<{ from?: string; to?: string }>(() => PERIODS[2].range());
  const [actorUserId, setActorUserId] = useState("");
  const [actors, setActors] = useState<Array<{ id: string; label: string }>>([]);
  const [actionInput, setActionInput] = useState("");
  const [action, setAction] = useState("");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchAuditActors()
      .then((list) =>
        setActors(
          list
            .map((a) => ({
              id: a.id,
              label: `${a.name ?? a.phone ?? a.id.slice(0, 8)}${a.role ? ` — ${ROLE_LABELS[a.role] ?? a.role}` : ""}`,
            }))
            .sort((a, b) => a.label.localeCompare(b.label)),
        ),
      )
      .catch(() => setActors([]));
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetchAuditLog({
        skip,
        take: PAGE,
        action: action || undefined,
        category: category || undefined,
        actorUserId: actorUserId || undefined,
        ...range,
      });
      setRows(res.data ?? []);
      setTotal(res.total ?? 0);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Erreur audit");
    } finally {
      setLoading(false);
    }
  }, [skip, action, category, actorUserId, range]);

  useEffect(() => {
    void load();
  }, [load]);

  const choosePeriod = (id: string) => {
    const p = PERIODS.find((x) => x.id === id);
    if (!p) return;
    setPeriod(id);
    setSkip(0);
    setRange(p.range());
  };

  return (
    <div className="max-w-6xl mx-auto space-y-4">
      <PageHeader
        title="Journal d’audit"
        subtitle={`${total.toLocaleString("fr-FR")} événement(s) — qui a fait quoi dans l'admin (heures de Kinshasa)`}
        action={
          <BtnGhost
            onClick={() =>
              downloadCsv(
                "senga-audit.csv",
                ["Date", "Agent", "Téléphone agent", "Rôle", "Action", "Détails", "Compte visé", "Id"],
                rows.map((r) => [
                  r.createdAt,
                  r.actorName ?? r.actorUserId,
                  r.actorPhone ?? "",
                  r.actorRole ?? "",
                  actionLabel(r.action),
                  moneyDetails(r).join(" · "),
                  r.targetName ?? r.resourceType,
                  r.resourceId ?? "",
                ]),
              )
            }
            disabled={rows.length === 0}
          >
            Export CSV
          </BtnGhost>
        }
      />

      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap gap-2">
          {CATEGORIES.map((c) => (
            <button
              key={c.id || "all"}
              type="button"
              onClick={() => {
                setSkip(0);
                setCategory(c.id);
              }}
              className={`rounded-full px-3 py-1 text-sm border ${
                category === c.id ? "bg-indigo-600 text-white border-indigo-600" : "bg-white text-gray-700"
              }`}
            >
              {c.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap gap-2">
          {PERIODS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => choosePeriod(p.id)}
              className={`rounded-full px-3 py-1 text-xs border ${
                period === p.id ? "bg-gray-800 text-white border-gray-800" : "bg-white text-gray-700"
              }`}
            >
              {p.label}
            </button>
          ))}
        </div>
        <div className="flex flex-wrap items-end gap-3 text-sm">
          <label className="flex flex-col gap-1">
            <span className="text-gray-500">Du</span>
            <input
              type="date"
              className="rounded border px-2 py-1"
              value={range.from ?? ""}
              onChange={(e) => {
                setPeriod("custom");
                setSkip(0);
                setRange((r) => ({ ...r, from: e.target.value || undefined }));
              }}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-gray-500">Au</span>
            <input
              type="date"
              className="rounded border px-2 py-1"
              value={range.to ?? ""}
              onChange={(e) => {
                setPeriod("custom");
                setSkip(0);
                setRange((r) => ({ ...r, to: e.target.value || undefined }));
              }}
            />
          </label>
          <label className="flex flex-col gap-1 min-w-[220px]">
            <span className="text-gray-500">Agent</span>
            <select
              className="rounded border px-2 py-1"
              value={actorUserId}
              onChange={(e) => {
                setSkip(0);
                setActorUserId(e.target.value);
              }}
            >
              <option value="">Tous les agents</option>
              {actors.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.label}
                </option>
              ))}
            </select>
          </label>
          <form
            className="flex items-end gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              setSkip(0);
              setAction(actionInput.trim());
            }}
          >
            <TextInput value={actionInput} onChange={setActionInput} placeholder="Texte de l'action…" />
            <button type="submit" className="px-3 py-1.5 rounded-lg text-sm text-[#6C63FF] hover:bg-violet-50">
              Filtrer
            </button>
          </form>
        </div>
      </Card>

      {error && <ErrorBanner message={error} onRetry={load} />}
      {loading ? (
        <LoadingState />
      ) : rows.length === 0 ? (
        <EmptyState message="Aucun événement pour ces filtres" />
      ) : (
        <Card className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-gray-500">
                <th className="p-3">Date</th>
                <th className="p-3">Agent</th>
                <th className="p-3">Action</th>
                <th className="p-3">Détails</th>
                <th className="p-3">Compte visé</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => {
                const details = moneyDetails(r);
                return (
                  <tr key={r.id} className={`border-b align-top ${isWithdraw(r.action) ? "bg-amber-50/60" : ""}`}>
                    <td className="p-3 text-xs whitespace-nowrap">{when(r.createdAt)}</td>
                    <td className="p-3">
                      <div className="font-medium">{r.actorName ?? `${r.actorUserId.slice(0, 8)}…`}</div>
                      <div className="text-xs text-gray-500">
                        {[r.actorPhone, r.actorRole ? ROLE_LABELS[r.actorRole] ?? r.actorRole : null].filter(Boolean).join(" · ")}
                      </div>
                    </td>
                    <td className="p-3">
                      <div>{actionLabel(r.action)}</div>
                      {actionLabel(r.action) !== r.action ? <div className="text-xs text-gray-400 font-mono">{r.action}</div> : null}
                    </td>
                    <td className="p-3">{details.length ? details.join(" · ") : <span className="text-gray-400">—</span>}</td>
                    <td className="p-3 text-xs">
                      {r.targetName ? <div className="font-medium text-sm">{r.targetName}</div> : null}
                      <div className="text-gray-500">
                        {r.resourceType}
                        {r.resourceId ? ` · ${r.resourceId.slice(0, 8)}` : ""}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="flex items-center justify-between border-t px-3 py-2 text-sm text-gray-600">
            <span>{`${skip + 1}–${Math.min(skip + PAGE, total)} sur ${total.toLocaleString("fr-FR")}`}</span>
            <span className="flex gap-2">
              <BtnGhost onClick={() => setSkip(Math.max(0, skip - PAGE))} disabled={skip === 0}>
                Précédent
              </BtnGhost>
              <BtnGhost onClick={() => setSkip(skip + PAGE)} disabled={skip + PAGE >= total}>
                Suivant
              </BtnGhost>
            </span>
          </div>
        </Card>
      )}
    </div>
  );
}
