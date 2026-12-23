"use client";

import { useCallback, useEffect, useState } from "react";
import { fetchClientAppsConfig, updateClientAppsConfig } from "@/lib/api";
import { useAdmin } from "@/components/AdminProvider";
import { BtnPrimary, Card, ErrorBanner, LoadingState, PageHeader } from "@/components/ui";

export default function SecuritePage() {
  const { role } = useAdmin();
  if (role !== "SUPER_ADMIN") {
    return <ErrorBanner message="Page réservée au super administrateur." />;
  }
  return <SecondFactorSwitch />;
}

/** Super admin: second code at sign-in and before money moves. Moving it always takes a code. */
function SecondFactorSwitch() {
  const [on, setOn] = useState<boolean | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [ok, setOk] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setOn((await fetchClientAppsConfig()).adminSecurity?.secondFactor === true);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Impossible de lire le réglage");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function toggle() {
    setSaving(true);
    setError(null);
    setOk(null);
    try {
      const next = (await updateClientAppsConfig({ adminSecurity: { secondFactor: !on } })).adminSecurity?.secondFactor === true;
      setOn(next);
      setOk(next ? "Double vérification activée." : "Double vérification coupée.");
    } catch (e) {
      setError(e instanceof Error ? e.message : "Enregistrement impossible");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6 max-w-2xl">
      <PageHeader title="Double vérification" subtitle="Un second code pour protéger l'admin et l'argent." />
      {error && <ErrorBanner message={error} onRetry={on === null ? () => void load() : undefined} />}
      {on === null ? (
        !error && <LoadingState />
      ) : (
        <Card>
          <div className="space-y-4">
            <p className="text-base font-semibold" data-testid="second-factor-state">
              État : {on ? <span className="text-emerald-700">activée</span> : <span className="text-amber-700">coupée</span>}
            </p>
            <ul className="list-disc pl-5 text-sm text-gray-700 space-y-1">
              <li>Activée : un code par SMS ou e-mail à la connexion, puis à chaque crédit, débit ou retrait.</li>
              <li>Coupée : le PIN (ou Google) suffit pour entrer et pour déplacer de l&apos;argent.</li>
              <li>Dans les deux cas, les plafonds et les alertes aux super administrateurs restent actifs.</li>
            </ul>
            <p className="text-sm text-gray-600">
              Un code vous est envoyé pour changer ce réglage : ainsi, vous êtes sûr de pouvoir le recevoir.
            </p>
            <BtnPrimary onClick={() => void toggle()} disabled={saving}>
              {saving ? "Un instant…" : on ? "Couper la double vérification" : "Activer la double vérification"}
            </BtnPrimary>
            {ok && <p className="text-sm text-emerald-700">{ok}</p>}
          </div>
        </Card>
      )}
    </div>
  );
}
