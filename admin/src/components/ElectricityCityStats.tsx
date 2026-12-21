"use client";

import { useCallback, useEffect, useState } from "react";
import { EmptyState, ErrorBanner, LoadingState } from "@/components/ui";
import { formatCdf } from "@/lib/api";
import { fetchElectricityCityStats, formatUsd, type ElectricityCityStats as Stats } from "@/lib/electricity";

/** Jour de Kinshasa (AAAA-MM-JJ). */
function kinshasaToday() {
  return new Date(Date.now() + 60 * 60 * 1000).toISOString().slice(0, 10);
}

/** Sombela nga Courant : ce que chaque ville rapporte sur une période (ce mois par défaut). */
export function ElectricityCityStats() {
  const today = kinshasaToday();
  const [from, setFrom] = useState(`${today.slice(0, 8)}01`);
  const [to, setTo] = useState(today);
  const [stats, setStats] = useState<Stats | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setStats(await fetchElectricityCityStats(from, to));
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Chargement impossible");
    } finally {
      setLoading(false);
    }
  }, [from, to]);

  useEffect(() => {
    void load();
  }, [load]);

  const setMonth = (offset: number) => {
    const d = new Date(`${today.slice(0, 8)}01T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() + offset);
    const start = d.toISOString().slice(0, 10);
    const end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
    setFrom(start);
    setTo(end > today ? today : end);
  };

  const best = stats?.cities[0];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-3 rounded-xl border border-gray-200 bg-white px-4 py-3 text-sm">
        <label className="flex flex-col gap-1">
          <span className="text-xs text-gray-500">Du</span>
          <input
            type="date"
            value={from}
            max={to}
            onChange={(e) => e.target.value && setFrom(e.target.value)}
            className="rounded-lg border px-3 py-2"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="text-xs text-gray-500">Au</span>
          <input
            type="date"
            value={to}
            min={from}
            max={today}
            onChange={(e) => e.target.value && setTo(e.target.value)}
            className="rounded-lg border px-3 py-2"
          />
        </label>
        <button type="button" onClick={() => setMonth(0)} className="rounded-full border px-3 py-2 text-xs">
          Ce mois
        </button>
        <button type="button" onClick={() => setMonth(-1)} className="rounded-full border px-3 py-2 text-xs">
          Mois dernier
        </button>
      </div>

      {error ? <ErrorBanner message={error} onRetry={() => void load()} /> : null}
      {loading ? (
        <LoadingState message="Calcul par ville…" />
      ) : !stats || stats.cities.length === 0 ? (
        <EmptyState message="Aucune commande terminée ou remboursée sur cette période." />
      ) : (
        <>
          {best && best.netCdf > 0 ? (
            <p className="rounded-xl bg-emerald-50 px-4 py-2 text-sm text-emerald-900">
              🏆 La ville qui rapporte le plus : <strong>{best.cityName}</strong> — {formatCdf(best.netCdf)} gagnés par SENGA
              ({best.completedCount} commande{best.completedCount > 1 ? "s" : ""}).
            </p>
          ) : null}
          <div className="overflow-x-auto rounded-xl border border-gray-200 bg-white">
            <table className="w-full text-sm">
              <thead className="bg-gray-50 text-left text-xs text-gray-500">
                <tr>
                  <th className="px-3 py-2">Ville</th>
                  <th className="px-3 py-2 text-right">Terminées</th>
                  <th className="px-3 py-2 text-right">Remboursées</th>
                  <th className="px-3 py-2 text-right">Courant vendu</th>
                  <th className="px-3 py-2 text-right">Frais SENGA</th>
                  <th className="px-3 py-2 text-right">Part des agents</th>
                  <th className="px-3 py-2 text-right">Gain SENGA</th>
                </tr>
              </thead>
              <tbody>
                {stats.cities.map((c) => (
                  <tr key={c.city ?? "none"} className="border-t">
                    <td className="px-3 py-2 font-medium">{c.cityName}</td>
                    <td className="px-3 py-2 text-right">{c.completedCount}</td>
                    <td className="px-3 py-2 text-right">{c.refundedCount}</td>
                    <td className="px-3 py-2 text-right">
                      {c.soldUsd > 0 ? `${formatUsd(c.soldUsd)} · ` : ""}
                      {formatCdf(c.soldCdf)}
                    </td>
                    <td className="px-3 py-2 text-right">{formatCdf(c.feesCdf)}</td>
                    <td className="px-3 py-2 text-right">{formatCdf(c.agentSharesCdf)}</td>
                    <td className="px-3 py-2 text-right font-semibold">{formatCdf(c.netCdf)}</td>
                  </tr>
                ))}
              </tbody>
              <tfoot className="border-t bg-gray-50 font-semibold">
                <tr>
                  <td className="px-3 py-2">Total</td>
                  <td className="px-3 py-2 text-right">{stats.totals.completedCount}</td>
                  <td className="px-3 py-2 text-right">{stats.totals.refundedCount}</td>
                  <td className="px-3 py-2 text-right">
                    {stats.totals.soldUsd > 0 ? `${formatUsd(stats.totals.soldUsd)} · ` : ""}
                    {formatCdf(stats.totals.soldCdf)}
                  </td>
                  <td className="px-3 py-2 text-right">{formatCdf(stats.totals.feesCdf)}</td>
                  <td className="px-3 py-2 text-right">{formatCdf(stats.totals.agentSharesCdf)}</td>
                  <td className="px-3 py-2 text-right">{formatCdf(stats.totals.netCdf)}</td>
                </tr>
              </tfoot>
            </table>
          </div>
          <p className="text-xs text-gray-500">
            Gain SENGA = frais payés par les clients − part versée aux agents. Commandes terminées ou remboursées entre le{" "}
            {stats.from} et le {stats.to} (heure de Kinshasa). Les comptes de démonstration ne sont pas comptés.
          </p>
        </>
      )}
    </div>
  );
}
