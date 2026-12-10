#!/usr/bin/env bash
# Met en veille ou rallume les services web de staging (mova-stg-*) sur Render.
# Render ne facture pas un service en veille : le staging ne coûte que pendant
# les déploiements et les tests. La base et le Redis de staging restent allumés.
#
#   bash scripts/render-staging-power.sh resume   # rallume et attend la fin du réveil
#   bash scripts/render-staging-power.sh suspend  # remet en veille
#
# Variables : RENDER_API_KEY (requis), RENDER_SERVICES_FILE (défaut config/render-services.staging.json).
set -euo pipefail

ACTION="${1:-}"
case "$ACTION" in resume|suspend) ;; *) echo "usage: $0 resume|suspend" >&2; exit 2 ;; esac
: "${RENDER_API_KEY:?RENDER_API_KEY manquant}"
FILE="${RENDER_SERVICES_FILE:-config/render-services.staging.json}"
API="https://api.render.com/v1"

if [ ! -f "$FILE" ]; then
  echo "::notice::$FILE absent — staging non configuré, rien à faire."
  exit 0
fi

# Garde-fou : uniquement des services dont le nom commence par mova-stg-.
mapfile -t IDS < <(jq -r '.services | to_entries[] | .value.id // empty' "$FILE")
[ "${#IDS[@]}" -gt 0 ] || { echo "::error::aucun service dans $FILE"; exit 1; }

state() { # → "suspended" | "not_suspended" | "" (nom vérifié)
  local body
  body=$(curl -sS --max-time 30 -H "Authorization: Bearer $RENDER_API_KEY" -H "Accept: application/json" "$API/services/$1")
  local name
  name=$(jq -r '.name // empty' <<<"$body")
  case "$name" in
    mova-stg-*) jq -r '.suspended // empty' <<<"$body" ;;
    *) echo "::error::$1 n'est pas un service de staging (nom: ${name:-inconnu}) — arrêt." >&2; return 3 ;;
  esac
}

for id in "${IDS[@]}"; do
  current=$(state "$id")
  if [ "$ACTION" = resume ] && [ "$current" = not_suspended ]; then echo "$id déjà allumé"; continue; fi
  if [ "$ACTION" = suspend ] && [ "$current" = suspended ]; then echo "$id déjà en veille"; continue; fi
  code=$(curl -sS -o /dev/null -w '%{http_code}' --max-time 30 -X POST \
    -H "Authorization: Bearer $RENDER_API_KEY" -H "Accept: application/json" "$API/services/$id/$ACTION")
  echo "$ACTION $id → HTTP $code"
  case "$code" in 2*) ;; *) echo "::warning::$ACTION $id a renvoyé HTTP $code" ;; esac
done

if [ "$ACTION" = resume ]; then
  # Attendre que Render ait levé la veille sur chaque service (le déploiement attend ensuite qu'ils soient en ligne).
  for attempt in $(seq 1 30); do
    pending=0
    for id in "${IDS[@]}"; do [ "$(state "$id")" = not_suspended ] || pending=$((pending + 1)); done
    [ "$pending" -eq 0 ] && { echo "Staging rallumé (${#IDS[@]} services)."; exit 0; }
    echo "En attente du réveil de $pending service(s)…"; sleep 10
  done
  echo "::error::le staging ne s'est pas rallumé à temps"; exit 1
fi
echo "Staging en veille (${#IDS[@]} services)."
