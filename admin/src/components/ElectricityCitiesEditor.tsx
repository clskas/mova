"use client";

import { useEffect, useState } from "react";
import { fetchUsers, MOVA_CITIES, type AdminUser } from "@/lib/api";
import { cityIdOf, type ElectricitySettings } from "@/lib/electricity";
import { FieldLabel, SelectInput } from "@/components/ui";

const CITY_NAME: Record<string, string> = Object.fromEntries(MOVA_CITIES.map((n) => [cityIdOf(n), n]));
const nameOf = (id: string) => CITY_NAME[id] ?? id;
/** Niveau d'accès des agents Enka (admin › Utilisateurs). */
const ENKA_AGENT_LEVEL = "courant-enka";

function staffName(u: AdminUser): string {
  const name = [u.firstName, u.lastName].filter(Boolean).join(" ").trim();
  return name || u.phone || u.email || u.id;
}

/**
 * Villes servies par Enka et ville de chaque agent : une commande de Beni va aux agents de
 * Beni, une de Butembo aux agents de Butembo. Un agent sans ville voit toutes les commandes.
 */
export function ElectricityCitiesEditor({
  form,
  readOnly,
  onChange,
}: {
  form: ElectricitySettings;
  readOnly: boolean;
  onChange: (next: Pick<ElectricitySettings, "cities" | "agentCities">) => void;
}) {
  const cities = form.cities ?? [];
  const agentCities = form.agentCities ?? {};
  const [agents, setAgents] = useState<AdminUser[]>([]);
  const [agentsError, setAgentsError] = useState<string | null>(null);

  useEffect(() => {
    fetchUsers(0, 200, undefined, false, undefined, { role: "SUPPORT" })
      .then((r) => setAgents(r.data.filter((u) => (u.accessLevelIds ?? []).includes(ENKA_AGENT_LEVEL))))
      .catch((e) => setAgentsError(e instanceof Error ? e.message : "Liste des agents indisponible"));
  }, []);

  const setCities = (next: string[]) => {
    // Un agent rattaché à une ville retirée revient à « toutes les villes ».
    const kept = Object.fromEntries(Object.entries(agentCities).filter(([, c]) => next.includes(c)));
    onChange({ cities: next, agentCities: kept });
  };
  const setAgentCity = (userId: string, city: string) => {
    const next = { ...agentCities };
    if (city) next[userId] = city;
    else delete next[userId];
    onChange({ cities, agentCities: next });
  };

  const others = MOVA_CITIES.map(cityIdOf).filter((id) => !cities.includes(id));
  // Agents déjà rattachés mais absents de la liste (autre rôle) : affichés par identifiant.
  const listed = new Set(agents.map((a) => a.id));
  const extra = Object.keys(agentCities).filter((id) => !listed.has(id));

  return (
    <div className="space-y-3">
      <div>
        <FieldLabel>Villes servies (la ville où se trouve le client, lue par sa position)</FieldLabel>
        <div className="flex flex-wrap gap-2">
          {cities.map((id) => (
            <span key={id} className="inline-flex items-center gap-1 rounded-full bg-[#6C63FF] px-3 py-1 text-sm text-white">
              {nameOf(id)}
              {!readOnly && (
                <button type="button" aria-label={`Retirer ${nameOf(id)}`} onClick={() => setCities(cities.filter((c) => c !== id))}>
                  ×
                </button>
              )}
            </span>
          ))}
          {cities.length === 0 && <span className="text-sm text-gray-500">Aucune : pas de choix de ville, tous les agents voient tout.</span>}
        </div>
        {!readOnly && others.length > 0 && (
          <div className="mt-2 max-w-xs">
            <SelectInput
              value=""
              onChange={(v) => v && setCities([...cities, v])}
              options={[{ value: "", label: "Ajouter une ville…" }, ...others.map((id) => ({ value: id, label: nameOf(id) }))]}
            />
          </div>
        )}
      </div>

      <div>
        <FieldLabel>Ville de chaque agent</FieldLabel>
        {agentsError && <p className="text-sm text-red-700">{agentsError}</p>}
        {agents.length === 0 && extra.length === 0 && !agentsError ? (
          <p className="text-sm text-gray-500">
            Aucun agent Enka pour l’instant (compte staff rôle Support avec « Sombela nga Courant — traiter les commandes »).
          </p>
        ) : (
          <div className="divide-y divide-gray-100 rounded-lg border border-gray-200">
            {[...agents.map((a) => ({ id: a.id, label: staffName(a) })), ...extra.map((id) => ({ id, label: id }))].map((a) => (
              <div key={a.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                <span>{a.label}</span>
                <div className="w-44">
                  <SelectInput
                    value={agentCities[a.id] ?? ""}
                    disabled={readOnly}
                    onChange={(v) => setAgentCity(a.id, v)}
                    options={[
                      { value: "", label: "Toutes les villes" },
                      ...cities.map((id) => ({ value: id, label: nameOf(id) })),
                    ]}
                  />
                </div>
              </div>
            ))}
          </div>
        )}
        <p className="mt-1 text-xs text-gray-500">
          Un agent ne reçoit que les commandes de sa ville (et celles passées depuis une ancienne version de l’app, sans ville).
          N’oubliez pas « Enregistrer » en bas de la page.
        </p>
      </div>
    </div>
  );
}
