# Suivi de charge du serveur Hetzner des applications (afrisoft-apps-1)

- `apps-metrics.py` → `/opt/apps/monitor/apps-metrics.py`
- `apps-metrics.service` + `apps-metrics.timer` → `/etc/systemd/system/` : une mesure toutes les 5 min
  dans `/var/lib/apps-metrics/samples.jsonl` (8 jours gardés).
- `/opt/apps/monitor/expected-containers.txt` : conteneurs qui doivent tourner (un nom par ligne).
  À mettre à jour quand on ajoute ou retire un conteneur : `docker ps --format '{{.Names}}' | sort`.
- `.github/workflows/monitor-hetzner-load.yml` lit le résumé 24 h chaque heure et ouvre une issue
  `charge-hetzner` si un seuil est dépassé (elle se ferme toute seule au retour à la normale).

## Clé de lecture pour GitHub

Clé dédiée, limitée à la commande `report` (lecture seule) :

```bash
ssh-keygen -t ed25519 -N "" -C hetzner-apps-metrics-readonly -f k
ssh -i ~/.ssh/afrisoft_apps root@5.222.69.164 \
  "echo 'restrict,command=\"/usr/bin/python3 /opt/apps/monitor/apps-metrics.py report\" $(cat k.pub)' >> /root/.ssh/authorized_keys"
ssh-keyscan -t ed25519 5.222.69.164 > kh
gh secret set HETZNER_METRICS_KEY -R clskas/mova < k
gh secret set HETZNER_APPS_KNOWN_HOSTS -R clskas/mova < kh
rm -f k k.pub kh
```

Sans ces deux secrets, le contrôle GitHub s'arrête avec un simple avertissement.
