"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import {
  fetchWalletTopUps,
  type WalletTopUp,
  type WalletTopUpFilters,
  type WalletTopUpPage,
  type WalletTopUpRowStatus,
} from "@/lib/api";
import { useAdmin } from "@/components/AdminProvider";
import { Card, ErrorBanner, LoadingState, PageHeader } from "@/components/ui";

const PAGE = 50;
const STATUS_LABELS: Record<WalletTopUpRowStatus, string> = {
  COMPLETED: "Réussie",
  PENDING: "En attente",
  FAILED: "Échouée",
  CANCELLED: "Annulée par l'utilisateur",
};
const STATUS_STYLES: Record<WalletTopUpRowStatus, string> = {
  COMPLETED: "bg-emerald-100 text-emerald-800",
  PENDING: "bg-amber-100 text-amber-800",
  FAILED: "bg-red-100 text-red-800",
  CANCELLED: "bg-gray-100 text-gray-700",
};
const OPERATOR_LABELS: Record<string, string> = {
  MPESA: "M-Pesa",
  AIRTEL: "Airtel Money",
  ORANGE: "Orange Money",
  AFRIMONEY: "AfriMoney",
  OTHER: "Autre",
};
const ROLE_LABELS: Record<string, string> = {
  PASSENGER: "Client",
  DRIVER: "Chauffeur",
  RESTAURANT: "Partenaire",
  RENTAL_PARTNER: "Loueur",
  SUPPORT: "Support",
  CITY_ADMIN: "Admin ville",
  ADMIN: "Admin",
  SUPER_ADMIN: "Super admin",
};

const fc = (n: number) => `${Math.round(n).toLocaleString("fr-FR")} FC`;

/** AAAA-MM-JJ à Kinshasa (UTC+1). */
function kinshasaDay(offsetDays = 0): string {
  const d = new Date(Date.now() + 3600_000 - offsetDays * 86_400_000);
  return d.toISOString().slice(0, 10);
}

const PERIODS: Array<{ id: string; label: string; range: () => { from?: string; to?: string } }> = [
  { id: "today", label: "Aujourd'hui", range: () => ({ from: kinshasaDay(), to: kinshasaDay() }) },
  { id: "yesterday", label: "Hier", range: () => ({ from: kinshasaDay(1), to: kinshasaDay(1) }) },
  { id: "7d", label: "7 jours", range: () => ({ from: kinshasaDay(6), to: kinshasaDay() }) },
  { id: "30d", label: "30 jours", range: () => ({ from: kinshasaDay(29), to: kinshasaDay() }) },
  {
    id: "month",
    label: "Ce mois",
    range: () => ({ from: `${kinshasaDay().slice(0, 8)}01`, to: kinshasaDay() }),
  },
  { id: "all", label: "Tout", range: () => ({}) },
];

function when(iso: string) {
  return new Date(iso).toLocaleString("fr-FR", {
    timeZone: "Africa/Kinshasa",
    day: "2-digit",
    month: "2-digit",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

/** Super admin : toutes les recharges du portefeuille des utilisateurs, avec filtres et totaux. */
export default function RechargesPortefeuillePage() {
  const { role } = useAdmin();
  const allowed = role === "SUPER_ADMIN";
  const [filters, setFilters] = useState<WalletTopUpFilters>(() => PERIODS[2].range());
  const [period, setPeriod] = useState("7d");
  const [search, setSearch] = useState("");
  const [minCdf, setMinCdf] = useState("");
  const [maxCdf, setMaxCdf] = useState("");
  const [skip, setSkip] = useState(0);
  const [page, setPage] = useState<WalletTopUpPage | null>(null);
  const [selected, setSelected] = useState<WalletTopUp | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!allowed) return;
    setLoading(true);
    setError(null);
    try {
      setPage(await fetchWalletTopUps({ ...filters, skip, take: PAGE }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Recharges indisponibles");
    } finally {
      setLoading(false);
    }
  }, [allowed, filters, skip]);

  useEffect(() => {
    void load();
  }, [load]);

  const setFilter = (patch: Partial<WalletTopUpFilters>) => {
    setSkip(0);
    setFilters((f) => ({ ...f, ...patch }));
  };
  const choosePeriod = (id: string) => {
    const p = PERIODS.find((x) => x.id === id);
    if (!p) return;
    setPeriod(id);
    setFilter({ from: undefined, to: undefined, ...p.range() });
  };
  const applySearch = () => {
    const toNum = (v: string) => (v.trim() && Number.isFinite(Number(v)) ? Math.round(Number(v)) : undefined);
    setFilter({ q: search.trim() || undefined, minCdf: toNum(minCdf), maxCdf: toNum(maxCdf) });
  };
  const reset = () => {
    setSearch("");
    setMinCdf("");
    setMaxCdf("");
    setPeriod("7d");
    setSkip(0);
    setFilters(PERIODS[2].range());
  };

  if (!allowed) {
    return (
      <div className="space-y-4">
        <PageHeader title="Recharges du portefeuille" subtitle="Réservé au super administrateur." />
      </div>
    );
  }

  const totals = page?.totals;
  const total = page?.total ?? 0;

  return (
    <div className="space-y-4">
      <PageHeader
        title="Recharges du portefeuille"
        subtitle="Toutes les recharges Mobile Money des portefeuilles SENGA (clients, chauffeurs, partenaires, trésorerie). Heures de Kinshasa."
      />

      <Card className="p-4 space-y-3">
        <div className="flex flex-wrap gap-2">
          {PERIODS.map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => choosePeriod(p.id)}
              className={`rounded-full px-3 py-1 text-sm border ${
                period === p.id ? "bg-indigo-600 text-white border-indigo-600" : "bg-white text-gray-700"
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
              value={filters.from ?? ""}
              onChange={(e) => {
                setPeriod("custom");
                setFilter({ from: e.target.value || undefined });
              }}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-gray-500">Au</span>
            <input
              type="date"
              className="rounded border px-2 py-1"
              value={filters.to ?? ""}
              onChange={(e) => {
                setPeriod("custom");
                setFilter({ to: e.target.value || undefined });
              }}
            />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-gray-500">Statut</span>
            <select
              className="rounded border px-2 py-1"
              value={filters.status ?? ""}
              onChange={(e) => setFilter({ status: (e.target.value || undefined) as WalletTopUpRowStatus | undefined })}
            >
              <option value="">Tous</option>
              {(Object.keys(STATUS_LABELS) as WalletTopUpRowStatus[]).map((s) => (
                <option key={s} value={s}>
                  {STATUS_LABELS[s]}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-gray-500">Opérateur</span>
            <select
              className="rounded border px-2 py-1"
              value={filters.operator ?? ""}
              onChange={(e) =>
                setFilter({ operator: (e.target.value || undefined) as WalletTopUpFilters["operator"] })
              }
            >
              <option value="">Tous</option>
              {Object.entries(OPERATOR_LABELS).map(([id, label]) => (
                <option key={id} value={id}>
                  {label}
                </option>
              ))}
            </select>
          </label>
        </div>
        <form
          className="flex flex-wrap items-end gap-3 text-sm"
          onSubmit={(e) => {
            e.preventDefault();
            applySearch();
          }}
        >
          <label className="flex flex-col gap-1 min-w-[240px] flex-1">
            <span className="text-gray-500">Utilisateur (nom, téléphone ou ID SENGA)</span>
            <input
              className="rounded border px-2 py-1"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="ex. 0812345678"
            />
          </label>
          <label className="flex flex-col gap-1 w-32">
            <span className="text-gray-500">Montant min (FC)</span>
            <input className="rounded border px-2 py-1" inputMode="numeric" value={minCdf} onChange={(e) => setMinCdf(e.target.value)} />
          </label>
          <label className="flex flex-col gap-1 w-32">
            <span className="text-gray-500">Montant max (FC)</span>
            <input className="rounded border px-2 py-1" inputMode="numeric" value={maxCdf} onChange={(e) => setMaxCdf(e.target.value)} />
          </label>
          <button type="submit" className="rounded bg-indigo-600 px-3 py-1.5 text-white">
            Filtrer
          </button>
          <button type="button" onClick={reset} className="rounded border px-3 py-1.5">
            Effacer les filtres
          </button>
        </form>
      </Card>

      {error ? <ErrorBanner message={error} /> : null}

      {totals ? (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-4">
          {(Object.keys(STATUS_LABELS) as WalletTopUpRowStatus[]).map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setFilter({ status: filters.status === s ? undefined : s })}
              className={`rounded-xl border p-3 text-left ${filters.status === s ? "ring-2 ring-indigo-500" : ""}`}
            >
              <div className="text-xs text-gray-500">{STATUS_LABELS[s]}</div>
              <div className="text-lg font-semibold">{fc(totals[s]?.amountCdf ?? 0)}</div>
              <div className="text-xs text-gray-500">
                {totals[s]?.count ?? 0} recharge{(totals[s]?.count ?? 0) > 1 ? "s" : ""}
              </div>
            </button>
          ))}
        </div>
      ) : null}

      <Card className="p-0 overflow-x-auto">
        {loading && !page ? (
          <div className="p-6">
            <LoadingState />
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-left text-gray-500">
              <tr>
                <th className="px-3 py-2">Date</th>
                <th className="px-3 py-2">Utilisateur</th>
                <th className="px-3 py-2">Type de compte</th>
                <th className="px-3 py-2 text-right">Montant</th>
                <th className="px-3 py-2">Opérateur</th>
                <th className="px-3 py-2">Statut</th>
                <th className="px-3 py-2">Référence</th>
              </tr>
            </thead>
            <tbody>
              {(page?.data ?? []).map((t) => (
                <tr key={t.id} className="border-t hover:bg-gray-50 cursor-pointer" onClick={() => setSelected(t)}>
                  <td className="px-3 py-2 whitespace-nowrap">{when(t.createdAt)}</td>
                  <td className="px-3 py-2">
                    <div className="font-medium">{t.userName ?? "—"}</div>
                    <div className="text-xs text-gray-500">{t.userPhone ?? t.userPublicId ?? ""}</div>
                  </td>
                  <td className="px-3 py-2">{t.userRole ? ROLE_LABELS[t.userRole] ?? t.userRole : "—"}</td>
                  <td className="px-3 py-2 text-right font-semibold whitespace-nowrap">{fc(t.amountCdf)}</td>
                  <td className="px-3 py-2">{OPERATOR_LABELS[t.operator] ?? t.operator}</td>
                  <td className="px-3 py-2">
                    <span className={`rounded-full px-2 py-0.5 text-xs ${STATUS_STYLES[t.status]}`}>{STATUS_LABELS[t.status]}</span>
                  </td>
                  <td className="px-3 py-2 font-mono text-xs">{t.reference ?? "—"}</td>
                </tr>
              ))}
              {page && page.data.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-3 py-8 text-center text-gray-500">
                    {page.searchMatched === 0 ? "Aucun utilisateur ne correspond à cette recherche." : "Aucune recharge pour ces filtres."}
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
        )}
        <div className="flex items-center justify-between border-t px-3 py-2 text-sm text-gray-600">
          <span>
            {total === 0 ? "0 recharge" : `${skip + 1}–${Math.min(skip + PAGE, total)} sur ${total.toLocaleString("fr-FR")}`}
          </span>
          <span className="flex gap-2">
            <button type="button" className="rounded border px-2 py-1 disabled:opacity-40" disabled={skip === 0} onClick={() => setSkip(Math.max(0, skip - PAGE))}>
              Précédent
            </button>
            <button type="button" className="rounded border px-2 py-1 disabled:opacity-40" disabled={skip + PAGE >= total} onClick={() => setSkip(skip + PAGE)}>
              Suivant
            </button>
          </span>
        </div>
      </Card>

      {selected ? (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4" onClick={() => setSelected(null)}>
          <div className="w-full max-w-lg rounded-2xl bg-white p-5 space-y-3" onClick={(e) => e.stopPropagation()}>
            <div className="flex items-center justify-between">
              <h2 className="text-lg font-semibold">Détail de la recharge</h2>
              <button type="button" className="text-gray-500" onClick={() => setSelected(null)}>
                Fermer
              </button>
            </div>
            <dl className="grid grid-cols-[150px_1fr] gap-y-2 text-sm">
              <dt className="text-gray-500">Date</dt>
              <dd>{when(selected.createdAt)}</dd>
              <dt className="text-gray-500">Utilisateur</dt>
              <dd>{selected.userName ?? "—"}</dd>
              <dt className="text-gray-500">Téléphone du compte</dt>
              <dd>{selected.userPhone ?? "—"}</dd>
              <dt className="text-gray-500">ID SENGA</dt>
              <dd>{selected.userPublicId ?? "—"}</dd>
              <dt className="text-gray-500">Type de compte</dt>
              <dd>{selected.userRole ? ROLE_LABELS[selected.userRole] ?? selected.userRole : "—"}</dd>
              <dt className="text-gray-500">Montant</dt>
              <dd className="font-semibold">{fc(selected.amountCdf)}</dd>
              <dt className="text-gray-500">Opérateur</dt>
              <dd>{OPERATOR_LABELS[selected.operator] ?? selected.operator}</dd>
              <dt className="text-gray-500">Statut</dt>
              <dd>{STATUS_LABELS[selected.status]}</dd>
              <dt className="text-gray-500">Libellé</dt>
              <dd>{selected.description ?? "—"}</dd>
              <dt className="text-gray-500">Référence</dt>
              <dd className="font-mono text-xs break-all">{selected.reference ?? "—"}</dd>
              <dt className="text-gray-500">Solde actuel du portefeuille</dt>
              <dd>{fc(selected.walletBalanceCdf)}</dd>
              <dt className="text-gray-500">ID du compte</dt>
              <dd className="font-mono text-xs break-all">{selected.userId}</dd>
            </dl>
            <Link href={`/utilisateurs?focus=${encodeURIComponent(selected.userId)}`} className="inline-block text-indigo-600 text-sm">
              Ouvrir la fiche de l&apos;utilisateur →
            </Link>
          </div>
        </div>
      ) : null}
    </div>
  );
}
