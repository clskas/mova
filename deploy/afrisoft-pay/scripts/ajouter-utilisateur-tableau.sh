#!/usr/bin/env bash
# Crée (ou remplace le mot de passe d') un compte du tableau de bord AfriSoft Pay
# (https://pay.afri-soft.com/tableau-de-bord).
#   bash ajouter-utilisateur-tableau.sh prenom.nom@afri-soft.com
# Le mot de passe est tapé par la personne, jamais affiché ni stocké en clair :
# seul son empreinte (scrypt + sel) va dans AFRISOFT_DASH_USERS du fichier .env.
# Retirer un compte : bash ajouter-utilisateur-tableau.sh --retirer prenom.nom@afri-soft.com
# Ce script gère les comptes « Propriétaire » (secours). Les autres comptes se créent
# en ligne, page « Comptes » du tableau de bord (Administrateur ou Lecteur).
set -euo pipefail

DIR=/opt/afrisoft-pay
ENV_FILE="$DIR/.env"
REMOVE=0
if [[ "${1:-}" == "--retirer" ]]; then REMOVE=1; shift; fi
EMAIL="$(echo "${1:-}" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"

if [[ ! "$EMAIL" =~ ^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$ ]]; then
  echo "ERREUR : adresse e-mail invalide. Exemple : bash $0 prenom.nom@afri-soft.com" >&2; exit 1
fi
[[ -f "$ENV_FILE" ]] || { echo "ERREUR : $ENV_FILE introuvable" >&2; exit 1; }
cd "$DIR"

CURRENT="$(grep -E '^AFRISOFT_DASH_USERS=' "$ENV_FILE" | tail -1 | cut -d= -f2- || true)"
# Entrées existantes, sans ce compte.
KEEP="$(echo "$CURRENT" | tr ',' '\n' | grep -v -E "^${EMAIL//./\.}\|" | grep -E '\|' | paste -sd, - || true)"

if [[ "$REMOVE" == "1" ]]; then
  NEW="$KEEP"
else
  read -r -s -p "Mot de passe pour $EMAIL (12 caractères minimum) : " P1; echo
  read -r -s -p "Confirmez le mot de passe : " P2; echo
  [[ "$P1" == "$P2" ]] || { echo "ERREUR : les deux mots de passe sont différents. Rien n'a été modifié." >&2; exit 1; }
  [[ ${#P1} -ge 12 ]] || { echo "ERREUR : 12 caractères minimum. Rien n'a été modifié." >&2; exit 1; }
  HASHED="$(printf '%s' "$P1" | docker compose exec -T payment node -e '
    const c = require("crypto"); let p = "";
    process.stdin.on("data", (d) => (p += d)).on("end", () => {
      const s = c.randomBytes(16); const h = c.scryptSync(p, s, 64);
      process.stdout.write(s.toString("hex") + "|" + h.toString("hex"));
    });')"
  unset P1 P2
  [[ "$HASHED" =~ ^[0-9a-f]{32}\|[0-9a-f]{128}$ ]] || { echo "ERREUR : calcul de l'empreinte impossible. Rien n'a été modifié." >&2; exit 1; }
  NEW="${KEEP:+$KEEP,}${EMAIL}|${HASHED}"
fi

BACKUP="$ENV_FILE.bak-$(date +%Y%m%d-%H%M%S)"
cp -p "$ENV_FILE" "$BACKUP"
if grep -q -E '^AFRISOFT_DASH_USERS=' "$ENV_FILE"; then
  grep -v -E '^AFRISOFT_DASH_USERS=' "$ENV_FILE" > "$ENV_FILE.tmp" && cat "$ENV_FILE.tmp" > "$ENV_FILE" && rm -f "$ENV_FILE.tmp"
fi
echo "AFRISOFT_DASH_USERS=${NEW}" >> "$ENV_FILE"
chmod 600 "$ENV_FILE"

echo "Redémarrage du hub..."
docker compose --profile hub up -d --force-recreate payment >/dev/null
sleep 20
if curl -fsS http://127.0.0.1:3000/health >/dev/null; then
  COUNT="$(echo "$NEW" | tr ',' '\n' | grep -c '|' || true)"
  if [[ "$REMOVE" == "1" ]]; then echo "OK : compte $EMAIL retiré. Comptes restants : $COUNT"; else echo "OK : compte $EMAIL prêt. Comptes : $COUNT"; fi
  echo "Tableau de bord : https://pay.afri-soft.com/tableau-de-bord"
else
  echo "ATTENTION : le hub ne répond pas. Ancienne configuration : $BACKUP" >&2; exit 1
fi
