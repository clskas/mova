"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import {
  fetchHubAdminPayments,
  fetchHubAdminSummary,
  type HubAdminFilters,
  type HubAdminPayment,
  type HubAdminSummary,
} from "@/lib/api";
import { useAdmin } from "@/components/AdminProvider";
import { Card, ErrorBanner, LoadingState, PageHeader } from "@/components/ui";

const APP_LABELS: Record<string, string> = {
  senga: "SENGA",
  yabisovip: "YABISO VIP",
  afrisoftshop: "AFRISOFT SHOP",
  reserva: "RESERVA",
  congowash: "CongoWash",
  phare: "Phare",
  wekka: "Wekka",
  safealert: "SafeAlerte",
};
const TELECOM_LABELS: Record<string, string> = { OM: "Orange Money", AM: "Airtel Money", MP: "M-Pesa", AF: "AfriMoney" };
const STATUS_LABELS: Record<string, string> = {
  COMPLETED: "Réussi",
  FAILED: "Échoué",
  PENDING: "En attente",
  PROCESSING: "En cours",
};
const KIND_LABELS: Record<string, string> = { COLLECT: "Encaissement", PAYOUT: "Retrait" };
const PAGE = 50;

const appLabel = (id: string) => APP_LABELS[id] ?? id;

function money(amount: number, currency: string) {
  return currency === "USD"
    ? `${amount.toLocaleString("fr-FR", { maximumFractionDigits: 2 })} $`
    : `${Math.round(amount).toLocaleString("fr-FR")} FC`;
}

function sumBy(rows: HubAdminSummary["byApp"], pred: (r: HubAdminSummary["byApp"][number]) => boolean) {
  const out: Record<string, { count: number; amount: number }> = {};
  for (const r of rows) {
    if (!pred(r)) continue;
    const cur = (out[r.currency] ??= { count: 0, amount: 0 });
    cur.count += r.count;
    cur.amount += r.amount;
  }
  return out;
}

function MoneyCell({ byCurrency }: { byCurrency: Record<string, { count: number; amount: number }> }) {
  const entries = Object.entries(byCurrency);
  if (!entries.length) return <span className="text-gray-400">—</span>;
  return (
    <span className="space-y-0.5 block">
      {entries.map(([cur, v]) => (
        <span key={cur} className="block">
          {money(v.amount, cur)} <span className="text-xs text-gray-500">({v.count})</span>
        </span>
      ))}
    </span>
  );
}

/**
 * Payment hub back office: payments of every app connected to the AfriSoft Pay hub,
 * per app and per operator, plus the detailed list. Read-only, super admin.
 */
export default function HubPaiementPage() {
  const { role } = useAdmin();
  const allowed = role === "SUPER_ADMIN";
  const [filters, setFilters] = useState<HubAdminFilters>({});
  const [summary, setSummary] = useState<HubAdminSummary | null>(null);
  const [items, setItems] = useState<HubAdminPayment[]>([]);
  const [total, setTotal] = useState(0);
  const [skip, setSkip] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!allowed) return;
    setLoading(true);
    setError(null);
    try {
      const [s, list] = await Promise.all([
        fetchHubAdminSummary({ from: filters.from, to: filters.to }),
        fetchHubAdminPayments({ ...filters, skip, take: PAGE }),
      ]);
      setSummary(s);
      setItems(list.items);
      setTotal(list.total);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Hub de paiement indisponible");
    } finally {
      setLoading(false);
    }
  }, [allowed, filters, skip]);

  useEffect(() => {
    void load();
  }, [load]);

  const apps = useMemo(() => {
    const ids = new Set<string>(summary?.apps ?? []);
    for (const r of summary?.byApp ?? []) ids.add(r.app);
    return Array.from(ids).sort((a, b) => (a === "senga" ? -1 : b === "senga" ? 1 : appLabel(a).localeCompare(appLabel(b))));
  }, [summary]);

  // Estimated balance per operator: completed collections minus completed payouts (fees not deducted).
  const operators = useMemo(() => {
    const out: Record<string, Record<string, { collect: number; payout: number }>> = {};
    for (const r of summary?.byTelecom ?? []) {
      const row = ((out[r.telecom] ??= {})[r.currency] ??= { collect: 0, payout: 0 });
      if (r.kind === "PAYOUT") row.payout += r.amount;
      else row.collect += r.amount;
    }
    return out;
  }, [summary]);

  if (!allowed) {
    return (
      <div className="p-4 max-w-3xl">
        <PageHeader title="Hub de paiement" />
        <p className="text-sm text-amber-700">Réservé au super administrateur.</p>
      </div>
    );
  }

  const setFilter = (patch: Partial<HubAdminFilters>) => {
    setSkip(0);
    setFilters((f) => ({ ...f, ...patch }));
  };

  return (
    <div className="p-4 space-y-6" data-testid="hub-paiement-page">
      <PageHeader
        title="Hub de paiement"
        subtitle="Paiements Mobile Money de toutes les applications branchées au hub AfriSoft Pay (lecture seule)."
      />
      {error && <ErrorBanner message={error} onRetry={() => void load()} />}

      <Card className="p-4">
        <div className="flex flex-wrap items-end gap-3 text-sm">
          <label>
            <span className="block text-gray-600">Du</span>
            <input type="date" className="rounded border px-2 py-1" value={filters.from ?? ""} onChange={(e) => setFilter({ from: e.target.value || undefined })} />
          </label>
          <label>
            <span className="block text-gray-600">Au</span>
            <input type="date" className="rounded border px-2 py-1" value={filters.to ?? ""} onChange={(e) => setFilter({ to: e.target.value || undefined })} />
          </label>
          <button type="button" className="rounded border px-3 py-1" onClick={() => void load()}>
            Actualiser
          </button>
        </div>
      </Card>

      {loading && !summary ? (
        <LoadingState message="Lecture du hub…" />
      ) : (
        <>
          <Card className="p-4 overflow-x-auto">
            <h2 className="font-semibold mb-3">Par application</h2>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-gray-500 border-b">
                  <th className="py-2 pr-3">Application</th>
                  <th className="py-2 pr-3">Encaissements réussis</th>
                  <th className="py-2 pr-3">Retraits réussis</th>
                  <th className="py-2 pr-3">Échoués</th>
                  <th className="py-2 pr-3">En attente</th>
                </tr>
              </thead>
              <tbody>
                {apps.map((app) => {
                  const rows = (summary?.byApp ?? []).filter((r) => r.app === app);
                  const count = (status: string) => rows.filter((r) => r.status === status).reduce((n, r) => n + r.count, 0);
                  return (
                    <tr key={app} className="border-b align-top">
                      <td className="py-2 pr-3">
                        <button type="button" className="font-medium text-[#6C63FF] hover:underline" onClick={() => setFilter({ app })}>
                          {appLabel(app)}
                        </button>
                      </td>
                      <td className="py-2 pr-3">
                        <MoneyCell byCurrency={sumBy(rows, (r) => r.kind !== "PAYOUT" && r.status === "COMPLETED")} />
                      </td>
                      <td className="py-2 pr-3">
                        <MoneyCell byCurrency={sumBy(rows, (r) => r.kind === "PAYOUT" && r.status === "COMPLETED")} />
                      </td>
                      <td className="py-2 pr-3">{count("FAILED") || "—"}</td>
                      <td className="py-2 pr-3">{count("PENDING") + count("PROCESSING") || "—"}</td>
                    </tr>
                  );
                })}
                {apps.length === 0 && (
                  <tr>
                    <td colSpan={5} className="py-3 text-gray-500">Aucun paiement sur cette période.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </Card>

          <Card className="p-4 overflow-x-auto">
            <h2 className="font-semibold">Par opérateur (estimation)</h2>
            <p className="text-xs text-gray-500 mb-3">
              Encaissements réussis moins retraits réussis passés par le hub. Les frais SerdiPay ne sont pas déduits et
              les opérations faites hors du hub n’y figurent pas : le solde exact reste celui du tableau de bord SerdiPay.
            </p>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-gray-500 border-b">
                  <th className="py-2 pr-3">Opérateur</th>
                  <th className="py-2 pr-3">Encaissé</th>
                  <th className="py-2 pr-3">Versé</th>
                  <th className="py-2 pr-3">Net estimé</th>
                </tr>
              </thead>
              <tbody>
                {(Object.entries(operators) as Array<[string, Record<string, { collect: number; payout: number }>]>).flatMap(([tel, byCur]) =>
                  (Object.entries(byCur) as Array<[string, { collect: number; payout: number }]>).map(([cur, v]) => (
                    <tr key={`${tel}-${cur}`} className="border-b">
                      <td className="py-2 pr-3">{TELECOM_LABELS[tel] ?? tel}</td>
                      <td className="py-2 pr-3">{money(v.collect, cur)}</td>
                      <td className="py-2 pr-3">{money(v.payout, cur)}</td>
                      <td className="py-2 pr-3 font-medium">{money(v.collect - v.payout, cur)}</td>
                    </tr>
                  )),
                )}
                {Object.keys(operators).length === 0 && (
                  <tr>
                    <td colSpan={4} className="py-3 text-gray-500">Aucune opération réussie sur cette période.</td>
                  </tr>
                )}
              </tbody>
            </table>
          </Card>

          <Card className="p-4 space-y-3 overflow-x-auto">
            <div className="flex flex-wrap items-end gap-3 text-sm">
              <h2 className="font-semibold mr-auto">Transactions ({total})</h2>
              <select className="rounded border px-2 py-1" value={filters.app ?? ""} onChange={(e) => setFilter({ app: e.target.value || undefined })}>
                <option value="">Toutes les applications</option>
                {apps.map((a) => (
                  <option key={a} value={a}>{appLabel(a)}</option>
                ))}
              </select>
              <select className="rounded border px-2 py-1" value={filters.status ?? ""} onChange={(e) => setFilter({ status: e.target.value || undefined })}>
                <option value="">Tous les statuts</option>
                {Object.entries(STATUS_LABELS).map(([k, l]) => (
                  <option key={k} value={k}>{l}</option>
                ))}
              </select>
              <select className="rounded border px-2 py-1" value={filters.kind ?? ""} onChange={(e) => setFilter({ kind: e.target.value || undefined })}>
                <option value="">Encaissements et retraits</option>
                <option value="COLLECT">Encaissements</option>
                <option value="PAYOUT">Retraits</option>
              </select>
              <select className="rounded border px-2 py-1" value={filters.currency ?? ""} onChange={(e) => setFilter({ currency: e.target.value || undefined })}>
                <option value="">FC et $</option>
                <option value="CDF">FC</option>
                <option value="USD">$</option>
              </select>
            </div>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-gray-500 border-b">
                  <th className="py-2 pr-3">Date</th>
                  <th className="py-2 pr-3">Application</th>
                  <th className="py-2 pr-3">Type</th>
                  <th className="py-2 pr-3">Montant</th>
                  <th className="py-2 pr-3">Opérateur</th>
                  <th className="py-2 pr-3">Numéro</th>
                  <th className="py-2 pr-3">Statut</th>
                  <th className="py-2 pr-3">Référence</th>
                </tr>
              </thead>
              <tbody>
                {items.map((p) => (
                  <tr key={p.id} className="border-b align-top">
                    <td className="py-2 pr-3 whitespace-nowrap">{new Date(p.createdAt).toLocaleString("fr-FR")}</td>
                    <td className="py-2 pr-3">{appLabel(p.app)}</td>
                    <td className="py-2 pr-3">{KIND_LABELS[p.kind] ?? p.kind}</td>
                    <td className="py-2 pr-3 whitespace-nowrap">{money(p.amount, p.currency)}</td>
                    <td className="py-2 pr-3">{TELECOM_LABELS[p.telecom] ?? p.telecom}</td>
                    <td className="py-2 pr-3">{p.phone}</td>
                    <td className="py-2 pr-3">
                      {STATUS_LABELS[p.status] ?? p.status}
                      {p.status === "FAILED" && p.failureReason && (
                        <span className="block text-xs text-gray-500">{p.failureReason}</span>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-xs text-gray-500 break-all">{p.reference}</td>
                  </tr>
                ))}
                {items.length === 0 && (
                  <tr>
                    <td colSpan={8} className="py-3 text-gray-500">Aucune transaction pour ces filtres.</td>
                  </tr>
                )}
              </tbody>
            </table>
            {total > PAGE && (
              <div className="flex items-center gap-3 text-sm">
                <button type="button" className="rounded border px-3 py-1 disabled:opacity-50" disabled={skip === 0 || loading} onClick={() => setSkip(Math.max(0, skip - PAGE))}>
                  Précédent
                </button>
                <span>
                  {skip + 1}–{Math.min(skip + PAGE, total)} sur {total}
                </span>
                <button type="button" className="rounded border px-3 py-1 disabled:opacity-50" disabled={skip + PAGE >= total || loading} onClick={() => setSkip(skip + PAGE)}>
                  Suivant
                </button>
              </div>
            )}
          </Card>
        </>
      )}
    </div>
  );
}
