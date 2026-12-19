"use client";

import { useEffect, useState } from "react";
import {
  dismissPartnerToast,
  getPartnerAlertUi,
  initPartnerAudioUnlock,
  setPartnerSoundMuted,
  subscribePartnerAlertUi,
  unlockPartnerAlerts,
  type PartnerAlertUi,
} from "@/lib/sound-alerts";

/** Bandeau « Activer le son », bouton couper/remettre le son et avis à l’écran (agent Enka). */
export function SoundAlertHost({ what }: { what: string }) {
  const [ui, setUi] = useState<PartnerAlertUi>({
    soundEnabled: false,
    needsUnlock: true,
    soundMuted: false,
    soundStyle: "senga",
    toast: null,
  });

  useEffect(() => {
    setUi(getPartnerAlertUi());
    const stop = initPartnerAudioUnlock();
    const unsubscribe = subscribePartnerAlertUi(setUi);
    return () => {
      stop();
      unsubscribe();
    };
  }, []);

  return (
    <>
      {ui.needsUnlock && !ui.soundMuted ? (
        <div className="flex items-center justify-between gap-3 rounded-xl border border-orange-200 bg-orange-50 px-4 py-3">
          <p className="text-sm text-orange-950">
            Activez le son pour entendre les <span className="font-semibold">{what}</span>.
          </p>
          <button
            type="button"
            onClick={() => void unlockPartnerAlerts({ fromBanner: true })}
            className="shrink-0 rounded-lg bg-orange-600 px-3 py-2 text-sm font-medium text-white"
          >
            Activer le son
          </button>
        </div>
      ) : (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => {
              if (ui.soundMuted) void unlockPartnerAlerts({ fromBanner: true });
              else setPartnerSoundMuted(true);
            }}
            className="rounded-full border border-gray-200 bg-white px-3 py-1 text-xs text-gray-600"
          >
            {ui.soundMuted ? "🔇 Son coupé — remettre le son" : "🔔 Son activé — couper"}
          </button>
        </div>
      )}
      {ui.toast ? (
        <div className="fixed bottom-[max(5rem,env(safe-area-inset-bottom))] left-3 right-3 z-[10070] mx-auto flex max-w-lg items-start justify-between gap-3 rounded-xl border border-orange-300 bg-white px-4 py-3 shadow-xl lg:bottom-6">
          <div className="min-w-0">
            <p className="font-semibold text-[#1A1A2E]">{ui.toast.title}</p>
            <p className="mt-0.5 text-sm text-gray-600">{ui.toast.body}</p>
          </div>
          <button
            type="button"
            onClick={dismissPartnerToast}
            className="shrink-0 rounded-lg bg-orange-600 px-3 py-2 text-sm font-medium text-white"
          >
            J&apos;ai vu
          </button>
        </div>
      ) : null}
    </>
  );
}
