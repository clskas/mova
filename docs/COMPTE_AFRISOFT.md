# Compte AfriSoft dans SENGA et SENGA Driver

Une seule connexion pour toutes les applications AfriSoft : téléphone, Google ou Apple mènent au même compte.
Service central : `compte.afri-soft.com` (OpenID Connect).

**Éteint par défaut.** Sans réglages, ou si le service central est en panne, l'application garde l'ancienne connexion.

## Allumer

1. Déclarer SENGA sur le Compte AfriSoft (`scripts/ajouter-application.mjs`) avec deux adresses de retour, sur l'adresse publique de la passerelle :
   - `https://<passerelle>/api/auth/afrisoft/retour/client` (SENGA)
   - `https://<passerelle>/api/auth/afrisoft/retour/pro` (SENGA Driver)
2. Y déclarer l'adresse de suppression `https://<passerelle>/api/auth/afrisoft/suppression` et sa clé.
3. Remplir sur `auth-service` seulement :

| Variable | Valeur |
|---|---|
| `COMPTE_AFRISOFT_URL` | `https://compte.afri-soft.com` |
| `COMPTE_AFRISOFT_CLIENT_ID` | identifiant de l'application |
| `COMPTE_AFRISOFT_CLIENT_SECRET` | secret de l'application |
| `COMPTE_AFRISOFT_RETOUR_URL` | `https://<passerelle>/api/auth/afrisoft/retour` (sans `/client` ni `/pro`) |
| `COMPTE_AFRISOFT_SUPPRESSION_CLE` | clé partagée pour les suppressions |

Pour éteindre : vider `COMPTE_AFRISOFT_URL`. `JWT_SECRET` chiffre les jetons de contrôle : le changer oblige à se reconnecter.

Les applications publiées avant ce changement gardent leur ancienne connexion. Il faut donc une nouvelle version.

## Règles

- Un ancien compte est retrouvé par Google, Apple ou le numéro. Il n'est relié qu'avec l'accord de la personne. Un refus ramène l'ancienne connexion.
- Numéro seul et compte inactif depuis 180 jours : la personne se connecte une fois comme avant (les opérateurs redonnent les numéros).
- Règle SENGA inchangée : un numéro sert soit à un passager, soit à un chauffeur. Dans la mauvaise application, un message dit laquelle ouvrir.
- Un nouveau chauffeur attend toujours la vérification de ses documents.
- Comptes de gestion, restaurants et partenaires de location : ancienne connexion. Comptes suspendus et numéros bloqués : refusés comme avant.
- Le PIN de l'application est toujours demandé.
- Au plus toutes les 15 minutes, `auth-service` demande si l'accès est toujours permis. Retiré : les sessions ouvertes par ce Compte AfriSoft se ferment dans tous les services. Panne : elles continuent.

## Suppression de compte

Le Compte AfriSoft envoie une demande signée : `verifier`, puis `supprimer` 7 jours plus tard.
Refus, avec la raison, s'il reste : une course, une commande ou une réservation, un litige, un paiement ou un retrait de moins de 24 heures,
une dette du chauffeur, de l'argent sur le portefeuille (même bloqué), ou si le compte est suspendu, gère SENGA ou un commerce.

L'effacement est celui de l'application. Si un service ne répond pas, rien n'est effacé dans le compte et la demande revient.
La suppression depuis l'application ne refuse que pour une course ou une livraison ; elle prévient que le solde est perdu.

## Essais

- `services/auth-service/src/auth/afrisoft-account.spec.ts` (faux service central)
- `mobile/test/compte_afrisoft_test.dart`
