"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { BtnPrimary, Card, ErrorBanner, LoadingState, PageHeader } from "@/components/ui";

type Operator = "VODACOM" | "AIRTEL" | "ORANGE" | "AFRICELL" | "AUTRE";
type Bucket = {
  attempts: number;
  received: number;
  lost: number;
  resends: number;
  medianMinutesToUse: number | null;
  successPct: number | null;
};
type Stats = {
  from: string;
  to: string;
  trackingSince: string | null;
  byOperator: Record<Operator, Bucket>;
  byDay: { day: string; byOperator: Record<Operator, Bucket> }[];
  total: Bucket;
};

const OPERATORS: { id: Operator; label: string }[] = [
  { id: "VODACOM", label: "Vodacom" },
  { id: "AIRTEL", label: "Airtel" },
  { id: "ORANGE", label: "Orange" },
  { id: "AFRICELL", label: "Africell" },
  { id: "AUTRE", label: "Autre" },
];

/** Below this success rate an operator is shown in red (with enough attempts to matter). */
const ALERT_PCT = 80;
const MIN_ATTEMPTS = 5;

function pctClass(b: Bucket): string {
  if (b.successPct == null) return "text-slate-400";
  if (b.attempts >= MIN_ATTEMPTS && b.successPct < ALERT_PCT) return "text-red-700 font-semibold";
  return "text-emerald-700";
}

const fmtPct = (b: Bucket) => (b.successPct == null ? "—" : `${b.successPct} %`);
const fmtMin = (m: number | null) => (m == null ? "—" : m < 1 ? "< 1 min" : `${m} min`);

/** How many SMS access codes reach people, per operator. */
export default function CodesSmsPage() {
  const [days, setDays] = useState(7);
  const [data, setData] = useState<Stats | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      setData(await apiFetch<Stats>(`/api/admin/otp-delivery-stats?days=${days}`));
    } catch (e) {
      setError(e instanceof Error ? e.message : "Chargement impossible");
    } finally {
      setLoading(false);
    }
  }, [days]);

  useEffect(() => {
    void load();
  }, [load]);

  const alerts = data
    ? OPERATORS.filter(
        (o) => data.byOperator[o.id].attempts >= MIN_ATTEMPTS && (data.byOperator[o.id].successPct ?? 100) < ALERT_PCT,
      )
    : [];

  return (
    <div className="p-4 space-y-6 max-w-5xl">
      <PageHeader
        title="Codes SMS"
        subtitle="Combien de codes de vérification (inscription, connexion, PIN oublié) arrivent vraiment aux clients, par opérateur."
      />

      <Card className="p-4 text-sm space-y-2">
        <p>
          SerdiPay dit seulement « SMS accepté », jamais « SMS livré ». On mesure donc la livraison de notre côté :
          un client qui a demandé un code puis l&apos;a tapé l&apos;a <strong>reçu</strong>. S&apos;il n&apos;a jamais tapé de code, il
          est compté <strong>perdu</strong> (SMS non arrivé, arrivé trop tard, ou client qui a abandonné).
        </p>
        <p className="text-slate-600">
          Les demandes répétées du même numéro à moins de 15 minutes d&apos;écart comptent pour une seule tentative ; les
          demandes en plus sont les <strong>renvois</strong>. Un taux sous {ALERT_PCT} % apparaît en rouge : c&apos;est le
          signe d&apos;un problème chez SerdiPay ou chez l&apos;opérateur.
        </p>
        <div className="flex items-center gap-2 pt-1">
          <label htmlFor="days">Période :</label>
          <select
            id="days"
            className="border rounded px-2 py-1"
            value={days}
            onChange={(e) => setDays(Number(e.target.value))}
          >
            <option value={1}>24 dernières heures</option>
            <option value={7}>7 derniers jours</option>
            <option value={30}>30 derniers jours</option>
          </select>
          <BtnPrimary onClick={() => void load()} disabled={loading}>
            Actualiser
          </BtnPrimary>
        </div>
      </Card>

      {error && <ErrorBanner message={error} />}
      {loading && !data && <LoadingState />}

      {data && !data.trackingSince && (
        <Card className="p-4 text-sm">
          La mesure vient de démarrer : les chiffres apparaîtront dès qu&apos;un client aura tapé un code reçu par SMS.
        </Card>
      )}

      {data && data.trackingSince && (
        <>
          {alerts.length > 0 && (
            <Card className="p-4 text-sm border-red-300 bg-red-50">
              ⚠ Beaucoup de codes perdus chez {alerts.map((a) => a.label).join(", ")}. Signalez-le à SerdiPay avec les
              chiffres ci-dessous.
            </Card>
          )}

          <Card className="p-4 overflow-x-auto">
            <h2 className="font-semibold mb-2">Par opérateur</h2>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-slate-500">
                  <th className="py-1">Opérateur</th>
                  <th>Tentatives</th>
                  <th>Codes reçus</th>
                  <th>Codes perdus</th>
                  <th>Taux de réception</th>
                  <th>Renvois</th>
                  <th>Délai habituel</th>
                </tr>
              </thead>
              <tbody>
                {OPERATORS.filter((o) => data.byOperator[o.id].attempts > 0).map((o) => {
                  const b = data.byOperator[o.id];
                  return (
                    <tr key={o.id} className="border-t">
                      <td className="py-1">{o.label}</td>
                      <td>{b.attempts}</td>
                      <td>{b.received}</td>
                      <td>{b.lost}</td>
                      <td className={pctClass(b)}>{fmtPct(b)}</td>
                      <td>{b.resends}</td>
                      <td>{fmtMin(b.medianMinutesToUse)}</td>
                    </tr>
                  );
                })}
                <tr className="border-t font-semibold">
                  <td className="py-1">Total</td>
                  <td>{data.total.attempts}</td>
                  <td>{data.total.received}</td>
                  <td>{data.total.lost}</td>
                  <td className={pctClass(data.total)}>{fmtPct(data.total)}</td>
                  <td>{data.total.resends}</td>
                  <td>{fmtMin(data.total.medianMinutesToUse)}</td>
                </tr>
              </tbody>
            </table>
            <p className="text-xs text-slate-500 mt-2">
              « Délai habituel » : temps entre la demande et le code tapé, pour la moitié des clients. Mesure depuis le{" "}
              {new Date(data.trackingSince).toLocaleString("fr-FR")}.
            </p>
          </Card>

          <Card className="p-4 overflow-x-auto">
            <h2 className="font-semibold mb-2">Jour par jour (taux de réception)</h2>
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-slate-500">
                  <th className="py-1">Jour</th>
                  {OPERATORS.map((o) => (
                    <th key={o.id}>{o.label}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.byDay.map((d) => (
                  <tr key={d.day} className="border-t">
                    <td className="py-1">{new Date(`${d.day}T12:00:00Z`).toLocaleDateString("fr-FR")}</td>
                    {OPERATORS.map((o) => {
                      const b = d.byOperator[o.id];
                      return (
                        <td key={o.id} className={pctClass(b)}>
                          {b.attempts ? `${fmtPct(b)} (${b.received}/${b.attempts})` : "—"}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </>
      )}
    </div>
  );
}
