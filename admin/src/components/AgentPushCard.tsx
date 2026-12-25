"use client";

import { useEffect, useState } from "react";
import { disableAgentPush, enableAgentPush, readAgentPush, testAgentPush, type AgentPushState } from "@/lib/agent-push";

const HELP: Partial<Record<AgentPushState, string>> = {
  "ios-install":
    "Sur iPhone : touchez Partager, puis « Sur l’écran d’accueil ». Ouvrez ensuite SENGA Admin depuis cette icône et revenez ici.",
  unsupported: "Ce navigateur ne reçoit pas les notifications. Utilisez Chrome à jour.",
  blocked: "Les notifications sont bloquées pour ce site. Autorisez-les dans les réglages du navigateur, puis rechargez la page.",
  "server-off": "Les notifications ne sont pas encore activées sur le serveur SENGA.",
};

/** Agent Enka : être prévenu sur son téléphone même quand la page est fermée. */
export function AgentPushCard() {
  const [state, setState] = useState<AgentPushState>("loading");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    let gone = false;
    readAgentPush()
      .catch((): AgentPushState => "off")
      .then((s) => {
        if (!gone) setState(s);
      });
    return () => {
      gone = true;
    };
  }, []);

  const act = async (fn: () => Promise<void>) => {
    setBusy(true);
    setNote(null);
    try {
      await fn();
    } catch (e) {
      setNote(e instanceof Error ? e.message : "Action impossible. Réessayez.");
    } finally {
      setBusy(false);
    }
  };

  if (state === "loading") return null;
  const on = state === "on";
  return (
    <div
      className={`rounded-xl border px-4 py-3 text-sm ${on ? "border-green-200 bg-green-50 text-green-950" : "border-orange-200 bg-orange-50 text-orange-950"}`}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p>
          {on
            ? "Notifications activées : cet appareil vous prévient même quand la page est fermée."
            : HELP[state] ?? "Soyez prévenu des nouvelles commandes même quand cette page est fermée."}
        </p>
        <div className="flex gap-2">
          {on ? (
            <>
              <button
                type="button"
                disabled={busy}
                className="rounded-lg bg-green-700 px-3 py-2 font-semibold text-white disabled:opacity-50"
                onClick={() =>
                  void act(async () => {
                    const sent = await testAgentPush();
                    setNote(sent > 0 ? "Alerte de test envoyée." : "Aucun appareil n’a reçu le test. Désactivez puis réactivez.");
                  })
                }
              >
                Tester
              </button>
              <button
                type="button"
                disabled={busy}
                className="rounded-lg border border-green-300 px-3 py-2 disabled:opacity-50"
                onClick={() => void act(async () => setState(await disableAgentPush()))}
              >
                Désactiver
              </button>
            </>
          ) : state === "off" ? (
            <button
              type="button"
              disabled={busy}
              className="rounded-lg bg-orange-600 px-3 py-2 font-semibold text-white disabled:opacity-50"
              onClick={() => void act(async () => setState(await enableAgentPush()))}
            >
              Activer les notifications
            </button>
          ) : null}
        </div>
      </div>
      {note ? <p className="mt-2">{note}</p> : null}
    </div>
  );
}
