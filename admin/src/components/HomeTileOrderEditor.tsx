"use client";

import { useState } from "react";
import { updateClientAppsConfig, type ClientAppsConfig, type HomeTileId } from "@/lib/api";
import { BtnPrimary } from "@/components/ui";

/** Default order of the SENGA home tiles (same as @mova/shared HOME_TILE_IDS). */
export const HOME_TILE_IDS: HomeTileId[] = [
  "taxi",
  "delivery",
  "electricity",
  "scheduled",
  "carpool",
  "rental",
  "moving",
  "wallet",
  "history",
];

const LABELS: Record<HomeTileId, string> = {
  taxi: "Taxi / Moto-taxi",
  delivery: "Livraisons",
  electricity: "Sombela nga Courant (si placée sur l’accueil)",
  scheduled: "Réservation planifiée",
  carpool: "Covoiturage",
  rental: "Location véhicule",
  moving: "Déménagement",
  wallet: "Wallet SENGA",
  history: "Historique",
};

/** Known tiles once each, in the saved order; missing ones keep their default place at the end. */
export function homeTileOrderOf(config: Pick<ClientAppsConfig, "homeTileOrder">): HomeTileId[] {
  const out: HomeTileId[] = [];
  for (const id of config.homeTileOrder ?? []) {
    if (HOME_TILE_IDS.includes(id) && !out.includes(id)) out.push(id);
  }
  for (const id of HOME_TILE_IDS) if (!out.includes(id)) out.push(id);
  return out;
}

/**
 * Super admin: order of the tiles on the SENGA passenger home. The app reads it at each
 * opening of the home; a tile still shows only if its service is on.
 */
export function HomeTileOrderEditor({
  config,
  readOnly,
  onSaved,
}: {
  config: ClientAppsConfig;
  readOnly: boolean;
  onSaved: (next: ClientAppsConfig) => void;
}) {
  const [order, setOrder] = useState<HomeTileId[]>(() => homeTileOrderOf(config));
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const saved = homeTileOrderOf(config);
  const dirty = order.some((id, i) => saved[i] !== id);

  function move(index: number, delta: -1 | 1) {
    const to = index + delta;
    if (readOnly || to < 0 || to >= order.length) return;
    const next = [...order];
    [next[index], next[to]] = [next[to], next[index]];
    setOrder(next);
    setMsg(null);
  }

  async function save() {
    setSaving(true);
    setMsg(null);
    try {
      const updated = await updateClientAppsConfig({ homeTileOrder: order });
      onSaved(updated);
      setOrder(homeTileOrderOf(updated));
      setMsg({ ok: true, text: "Ordre enregistré. Les clients le voient à la prochaine ouverture de l’accueil." });
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "Enregistrement impossible" });
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-2">
      <p className="text-xs text-slate-500">
        Les tuiles s&apos;affichent deux par ligne, de gauche à droite, dans cet ordre. Une tuile dont le service
        est coupé reste cachée.
      </p>
      <ol className="divide-y divide-slate-200 rounded-lg border border-slate-200">
        {order.map((id, i) => (
          <li key={id} className="flex items-center justify-between gap-3 px-4 py-2 text-sm">
            <span>
              <span className="mr-2 inline-block w-5 text-right text-slate-400">{i + 1}.</span>
              {LABELS[id]}
            </span>
            <span className="flex gap-1">
              <button
                type="button"
                aria-label={`Monter ${LABELS[id]}`}
                className="rounded border border-slate-300 px-2 py-0.5 disabled:opacity-30"
                disabled={readOnly || saving || i === 0}
                onClick={() => move(i, -1)}
              >
                ↑
              </button>
              <button
                type="button"
                aria-label={`Descendre ${LABELS[id]}`}
                className="rounded border border-slate-300 px-2 py-0.5 disabled:opacity-30"
                disabled={readOnly || saving || i === order.length - 1}
                onClick={() => move(i, 1)}
              >
                ↓
              </button>
            </span>
          </li>
        ))}
      </ol>
      {!readOnly && (
        <div className="flex items-center gap-3">
          <BtnPrimary onClick={() => void save()} disabled={saving || !dirty}>
            {saving ? "Enregistrement…" : "Enregistrer l’ordre"}
          </BtnPrimary>
          <button
            type="button"
            className="text-sm text-slate-600 underline disabled:opacity-40"
            disabled={saving}
            onClick={() => {
              setOrder([...HOME_TILE_IDS]);
              setMsg(null);
            }}
          >
            Ordre par défaut
          </button>
        </div>
      )}
      {msg && <p className={`text-sm ${msg.ok ? "text-emerald-700" : "text-red-700"}`}>{msg.text}</p>}
    </div>
  );
}
