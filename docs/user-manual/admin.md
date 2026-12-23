# SENGA Admin (équipe interne)

Console web sur http://localhost:3002 en développement.

## Connexion

1. Saisissez votre numéro staff au format **+243**.
2. Entrez le code OTP reçu par SMS (en dev : **`123456`**).
3. Le badge en haut à droite indique votre rôle (Super admin, Support, Finance…).

### Deux preuves à chaque connexion

Le PIN seul ne suffit plus. Après la première preuve, la console en demande une seconde :

| Vous commencez par | Puis |
|---|---|
| Votre **PIN** | un code par SMS (bouton **Recevoir le code par e-mail** si le SMS n'arrive pas) |
| Un **SMS** (PIN oublié) | un code par e-mail, ou votre PIN si le compte n'a pas d'e-mail |
| **Google** | un code par SMS, ou votre PIN si le compte n'a pas de numéro |

La session dure 7 jours. Un nouveau compte qui n'a ni PIN ni deuxième adresse entre une fois avec une seule preuve et crée son PIN aussitôt. Changer le PIN, le numéro, l'e-mail ou Google d'un compte d'administration n'est possible que depuis la console, dans les 15 minutes après une connexion.

### Code de confirmation pour l'argent

Un code est demandé **à chaque** opération : créditer ou débiter un portefeuille, retrait Mobile Money, retrait et test d'envoi en dollars, solde d'un compte supprimé, achat ou correction du solde Enka, dépôt / reprise / correction d'une avance partenaire. Il l'est aussi pour créer ou modifier un compte d'administration. Le SMS indique l'opération et le montant : **s'il ne correspond pas à ce que vous faites, ne le saisissez pas.**

Plafonds par personne : **5 000 000 FC** par opération et **10 000 000 FC** par jour ; **5 000 $** par opération et par jour. Un montant confirmé compte dans le total du jour même si l'opérateur le refuse ensuite. Les super administrateurs reçoivent un e-mail et une alerte à chaque opération.

Réglages techniques (service d'authentification, Render) : `ADMIN_MONEY_MAX_CDF`, `ADMIN_MONEY_DAY_CDF`, `ADMIN_MONEY_MAX_USD`, `ADMIN_MONEY_DAY_USD`. En dernier recours, si ni SMS ni e-mail ne partent : `ADMIN_SECOND_FACTOR=off`, à retirer dès que possible.

**Interrupteur** : Admin → **Double vérification** (super administrateur). **Coupée par défaut.** Coupée : ni second code à la connexion, ni code pour l'argent ; les plafonds et les alertes restent. Activer ou couper demande toujours un code, pour être sûr que vous pouvez le recevoir. Effet en 15 secondes environ. Les personnes déjà connectées gardent leur session (7 jours au plus), mais le code leur est demandé pour chaque opération d'argent.

Seuls les comptes avec un rôle staff (SUPER_ADMIN, ADMIN, SUPPORT, FINANCE, CONTENT) peuvent accéder à la console. Les passagers et chauffeurs utilisent les applications mobiles.

## Niveaux d'accès par rôle

La console adapte le **menu latéral** et les **boutons d'action** selon votre rôle.

| Rôle | Profil type | Sections visibles | Peut modifier |
|------|-------------|-----------------|---------------|
| **SUPER_ADMIN** | Direction technique | Toutes | Toutes |
| **ADMIN** | Responsable opérations | Toutes | Toutes |
| **SUPPORT** | Agent support / KYC | Utilisateurs, Chauffeurs, KYC, Courses, Livraisons, Litiges, Planifiées, Locations, Déménagements, Covoiturage | KYC, litiges, statuts opérationnels (livraisons, planifiées, locations…) |
| **FINANCE** | Comptabilité | Tableau de bord, Portefeuille, Tarifs, Abonnements | Tarifs, abonnements, portefeuille |
| **CONTENT** | Contenu & partenaires | Restaurants, Tarifs, Communes, Locations, Catalogue location | Restaurants, communes, catalogue location, tarifs |

### Lecture seule

Sur certaines pages, votre rôle permet de **consulter** mais pas d'**enregistrer** (ex. SUPPORT sur Utilisateurs). Un message *« Accès lecture seule pour votre rôle »* s'affiche et le bouton **Enregistrer** est masqué.

### Redirection automatique

Si vous ouvrez une URL non autorisée (ex. FINANCE sur `/courses`), vous êtes redirigé vers la première page accessible pour votre rôle.

Source technique : `admin/src/lib/rbac.ts`.

## Modules

| Module | Usage |
|--------|-------|
| **Métriques** | Utilisateurs, chauffeurs, courses, revenus, litiges |
| **Analyses IA** | Résumé du jour (actualisé chaque heure) et questions en langage courant sur les chiffres agrégés (lecture seule ; ni téléphones, ni adresses envoyés à l'IA). Réservé au super administrateur. |
| **Utilisateurs** | Comptes de connexion (rôle Passager, Chauffeur, Restaurant, Location, staff). Les robots Test Lab sont masqués. |
| **Chauffeurs** | Profils véhicule / KYC uniquement. Un chauffeur réel a aussi le rôle Chauffeur dans Utilisateurs. Les profils sans compte (fantômes) sont masqués. |
| **KYC** | Approbation dossiers chauffeur / resto / location. Le **SUPER_ADMIN** et l'**ADMIN** filtrent par ville. Après validation partenaire : PIN affiché + renvoyer SMS/e-mail. |
| **Restaurants** | Partenaires SENGA Business (type : restaurant, supermarché, pharmacie, boutique) |
| **Courses** | Trajets en cours ; **trace GPS** dans le détail |
| **Livraisons** | Colis, repas, courses & commissions (ERRAND) ; trace GPS ; assignation chauffeur ; pour les courses, bloc **Ticket d'achat** avec la lecture IA du ticket (Conforme / À vérifier / Écart, indicatif) |
| **Planifiées** | Réservations à venir |
| **Locations** | Demandes de location véhicule |
| **Catalogue location** | Véhicules proposés à la location (jusqu'à 5 photos, tarifs journaliers, texte d'annonce du loueur) |
| **Déménagements** | Demandes passagers — proposées automatiquement aux chauffeurs utilitaire/camion éligibles ; assignation manuelle, statut et annulation |
| **Covoiturage** | Trajets publiés — statut et annulation |
| **Litiges** | Gestion des incidents ; **Brouillon de réponse (IA)** à relire puis copier (rien n'est envoyé automatiquement) |
| **Tarifs** | Grilles, majorations, commissions plateforme, codes promo. **Règles plateforme → Attente au départ et forte demande** : minutes gratuites et plafond de l'attente facturée ; majoration selon la demande (moyenne / forte, nombre minimum de demandes, plafond total avec pointe et nuit) |
| **Abonnements** | Offres abonnement passagers |
| **Portefeuille** | Soldes et opérations wallet |
| **Communes** | Zones de service par ville |
| **Sombela nga Courant** | Commandes de courant prépayé Enka à traiter par l'agent ; réglages du service ; solde SENGA chez Enka (voir ci-dessous) |
| **Avances chez les partenaires** | Argent déposé par SENGA chez certains partenaires et déduit à chaque commande (voir ci-dessous) |

## Suivi GPS (traces de route)

Pour les courses et livraisons **en cours** ou **terminées** :

1. Ouvrez **Courses** ou **Livraisons**.
2. Cliquez **Détail** sur une ligne.
3. La section **Trace GPS** affiche une carte avec :
   - **D** : point de départ (premier enregistrement)
   - **A** : dernière position connue
   - **Ligne** : trajet parcouru par le chauffeur ou coursier

La carte se rafraîchit automatiquement toutes les 10 secondes tant que la mission est active.

**Qui y a accès :** rôles avec les sections Courses / Livraisons (SUPER_ADMIN, ADMIN, SUPPORT).

## Chauffeurs — KYC et type d'engin

### Validation KYC

1. **KYC** ou **Chauffeurs → Détail** → **Approuver KYC**.
2. Un **PIN d’activation à 6 chiffres** s’affiche (et part en SMS / e-mail). Le chauffeur le saisit à la **première connexion** app. Ce PIN n’est **pas** lié au dépôt des pièces (les docs restent optionnels tant que la règle ci-dessous est inactive).
3. Pour un **restaurant** ou **loueur**, le même écran affiche le PIN de connexion et permet de le renvoyer si le SMS échoue.
4. Le chauffeur peut alors passer **En ligne** (sous réserve du type d’engin).

Des champs OCR (nom, numéro permis…) peuvent apparaître si le service d’analyse de documents est activé.

**Contrôle anti-falsification (IA)** : chaque document envoyé (pièce d'identité, permis, carte grise, assurance, contrôle technique, vignette) est examiné par l'IA. Sous le document, l'admin voit **Aucun signe vu**, **À vérifier de près** ou **Falsification possible**, avec les signes repérés (texte collé, polices différentes, photo d'écran, photocopie…). La fiche signale aussi un **numéro de pièce ou de permis déjà déclaré par un autre chauffeur**. Ce sont des indications : l'IA ne peut pas prouver qu'un document est authentique. En cas de doute, demandez l'original ou un appel vidéo avant de valider.

**Approuver un dossier** : dans **KYC**, le bouton **Approuver le dossier** reste grisé tant qu'un document envoyé n'a pas été approuvé un par un (bouton **Approuver** de chaque document). Un message indique combien de documents restent à traiter. Un document rejeté bloque aussi l'approbation, jusqu'à ce que le chauffeur ou le partenaire en envoie un nouveau. **Rejeter le dossier** reste toujours possible.

**Micro automatique (super admin)** : dans **Services SENGA → Micro automatique**, deux interrupteurs : SENGA Driver (le micro s'ouvre quand une course arrive) et **SENGA (passager)** (le micro s'ouvre quelques secondes à l'écran de commande, quand le chauffeur arrive et à la fin de la course ou de la livraison). Prend effet à la prochaine ouverture de l'app ; chaque utilisateur peut aussi le couper sur son téléphone.

**Ordre des tuiles de l'accueil SENGA (super admin)** : dans **Services SENGA → Ordre des tuiles sur l'accueil SENGA**, montez ou descendez chaque tuile avec les flèches ↑ ↓, puis **Enregistrer l'ordre**. Les tuiles s'affichent deux par ligne, de gauche à droite. Une tuile dont le service est coupé reste cachée. **Ordre par défaut** remet l'ordre d'origine. Les clients voient le nouvel ordre à la prochaine ouverture de l'accueil (application 1.0.91 ou plus récente).

**Couper l'IA (super admin)** : dans **Services SENGA**, l'interrupteur **Intelligence artificielle** coupe toute utilisation de l'IA en une minute, même s'il reste du crédit : pré-remplissage des documents, contrôle anti-falsification, assistant, scan des menus et annonces, contrôle des tickets, traductions automatiques et analyses IA. La plateforme continue de fonctionner : les documents sont vérifiés à la main, les formulaires remplis à la main, les textes restent en français.

**Vérification d'identité Smile ID** : dans la fiche chauffeur, le bouton **Créer le lien de vérification** prépare un lien Smile ID. Envoyez-le au chauffeur (**Copier le lien** ou **Envoyer par WhatsApp**). Le chauffeur l'ouvre sur son téléphone, photographie sa carte d'électeur, son passeport ou son permis, puis prend un selfie en direct. Smile ID contrôle l'authenticité du document et compare le visage du selfie à la photo de la pièce. Le résultat s'affiche dans la fiche : **Identité vérifiée**, **À vérifier de près** ou **Refusé par Smile ID**, avec le nom et le numéro lus sur le document et un reçu PDF. Le badge **Test (Sandbox)** signifie que le compte Smile ID est encore en mode test : les résultats ne sont pas réels.

**Smile ID dans l'application chauffeur** : dans **Règles plateforme**, la section **Vérification d'identité Smile ID** contient un interrupteur. Activé, l'application chauffeur affiche une carte **« Vérifier mon identité »** dans l'étape « Informations personnelles » du dossier. Le chauffeur lance lui-même la vérification et voit seulement où elle en est : en cours, vérifiée, ou non validée. Le détail du résultat reste dans la fiche admin. Après un refus, seul l'admin peut envoyer un nouveau lien, car chaque vérification est facturée. Désactivé, la carte est masquée.

### Contrôle des comptes

La page **Contrôle des comptes** (menu Portefeuille) montre le résultat du contrôle fait chaque nuit vers 1 h. Il vérifie trois choses :

- le solde de chaque portefeuille est égal à la somme de ses mouvements ;
- pour chaque commande payée en ligne dans les dernières 48 h, ce qui a été versé est égal à ce que le client a payé ;
- chaque bénéficiaire (chauffeur, livreur, restaurant, loueur, SENGA) a reçu exactement sa part.

Chaque anomalie indique la commande ou l'utilisateur, le montant attendu, le montant constaté et l'écart. Le bouton **Lancer le contrôle maintenant** refait la vérification. Ce contrôle ne déplace jamais d'argent : il signale seulement. Une caution de location encore chez SENGA apparaît « pour information ».

### Exiger des documents pour les jobs

Dans **Règles plateforme** (SUPER_ADMIN, ADMIN, **CITY_ADMIN** — section documents uniquement pour l’admin ville) :

- Option **« Exiger des documents valides pour recevoir les notifications »** (`requireDocumentsForJobs`).
- Inactive par défaut : le PIN est émis à l’approbation KYC même sans pièces.
- Active : le chauffeur doit avoir des justificatifs non expirés pour recevoir des offres (éligibilité jobs).

### Wallet chauffeur et cash

- **Retrait** = uniquement le **solde retirable** (wallet − holds). Les montants encaissés **cash** chez le client **ne** sont **pas** retirables via l’app.
- Commission sur course **espèces** → **dette** plateforme (le wallet peut rester à 0).
- Dette au-delà du seuil / règle solde positif → offres bloquées jusqu’à recharge ou règlement guichet.
- **Timeout cash** : le passager n’est plus bloqué tant que le paiement espèces est PENDING sans litige. Après le délai configuré sans signal « Cash non reçu » (montant sous le plafond), le paiement est auto-confirmé (`autoConfirmedAt`). Un litige chauffeur (`cashDisputedAt`) rebloque le passager et lui envoie une **notification push**.
- Paramétrage : **Règles plateforme → Paiements espèces (timeout)** — activer/désactiver, délai (heures), plafond FC.
- **Litiges** : filtres par type (SOS, espèces non reçues, fraude, accident, harcèlement), par statut (ouverts / clôturés), par période, et **recherche** (nom, téléphone, n° de course, texte). La page se met à jour seule toutes les 30 secondes. Sur un SOS ou un incident ouvert : **Je prends en charge** (la personne qui a signalé est prévenue dans l'app), **notes** de suivi (appel passé, police prévenue…), puis **Clôturer** avec une **issue** (résolu, remboursé / geste commercial, sanction, sans suite) et un commentaire : l'issue est envoyée à la personne qui a signalé. Un litige clôturé peut être **rouvert**. Un SOS non pris en charge en **2 minutes** déclenche une **relance** de l'équipe. Pour un SOS, **Voir le trajet** ouvre les positions envoyées pendant 30 minutes.
- **Langues des apps** (SuperAdmin uniquement) : afficher ou masquer chaque bouton de langue (English, Kiswahili, Lingala) ou toute la carte « Langue » dans SENGA et SENGA Driver. Le swahili et le lingala sont traduits automatiquement par l'IA sur le serveur (une seule fois, puis gardés en mémoire) ; une langue masquée n'est plus traduite.
- **Alertes SOS → SMS des alertes** (SuperAdmin uniquement) : activer / couper les SMS — à l'équipe pour chaque SOS, de relance, aux contacts d'urgence de l'utilisateur, à l'équipe pour les incidents non urgents (coupé par défaut) — et le **numéro de permanence** à qui l'app propose d'envoyer un SMS quand Internet ne passe pas. Les notifications dans l'app et l'admin restent toujours envoyées.
- **Litiges (détail)** : chaque fiche affiche le **nom et le téléphone** (bouton d'appel) de la personne qui signale et de l'autre partie, un lien **Fiche ↗** vers son compte et un lien vers la **course** ou la **livraison**. Un signal « Cash non reçu » crée un litige **espèces non reçues**, distinct d'une alerte SOS : c'est le **chauffeur / livreur** qui l'a signalé (c'est lui qui est tenu informé), le client est l'autre partie. Trois décisions : **Le client a payé** (le paiement est validé et le chauffeur payé normalement — réservé aux administrateurs), **Le client n'a pas payé** (la somme reste due, le client devra la régler avant sa prochaine commande), **Sans suite**.
- **Fraude / Anti-contournement** : signaux sur les **courses et les livraisons colis / express** — annulation par le client ou le chauffeur **au moins 3 minutes après l'acceptation**, binômes client/chauffeur récurrents, course ou livraison terminée **depuis plus de 24 h** sans paiement validé (les espèces déjà en litige sont traitées dans Litiges). Les comptes de l'équipe et de test sont ignorés. **Afficher la page ne crée rien** : pour chaque alerte, **Ouvrir un litige** ou **Faux positif**. Une personne déjà examinée sans nouveau signal passe dans **Déjà examinés** ; elle revient en tête si de nouveaux signaux apparaissent. **La personne soupçonnée n'est jamais prévenue** (ni à l'ouverture, ni à la prise en charge, ni à la clôture). Les liens ouvrent directement la fiche, la course ou la livraison.
- **Notifications des litiges** : l'équipe (agents ops) est prévenue de chaque litige ; les passagers / chauffeurs / partenaires ajoutés dans **Alertes SOS** ne reçoivent que les vraies **alertes SOS**.
- **Journal d'audit** : chaque modification faite dans l'admin (ajustement ou retrait de portefeuille, paiement marqué, statut, tarif, règle, compte…) est enregistrée automatiquement : qui, quoi, sur quel élément, avec les valeurs envoyées (jamais les codes PIN ni les mots de passe). Le journal est réservé aux rôles Administrateur et Super admin. Chaque ligne montre le **nom, le téléphone et le rôle de l'agent**, l'action en clair (par exemple « Retrait Mobile Money d'un portefeuille »), les **détails** (montant, opérateur, numéro qui a reçu l'argent, motif) et le **compte visé** (nom de l'utilisateur ou « Trésorerie SENGA »). Raccourcis **Retraits d'argent** (lignes surlignées) et **Mouvements d'argent** (retraits, ajustements, recharges, paiements marqués, opérations de trésorerie) ; filtres par période (Aujourd'hui, 7 jours, 30 jours, Ce mois, Tout, ou dates Du / Au, heure de Kinshasa) et par **agent**. **Export CSV** reprend ces colonnes.
- **Administrateur de ville** : il ne voit et ne modifie que sa ville (communes, locations, véhicules de location, score des chauffeurs). Les réglages nationaux — provinces, villes, politiques d'annulation, tranches de poids des colis — et le journal d'audit sont réservés aux Administrateurs et Super admins. Seul un Super admin peut désactiver un compte de l'équipe.
- **Garde-fous** : confirmation avant un crédit / débit / retrait de portefeuille, la mise en maintenance, la désactivation d'un code promo et l'activation d'un abonnement (avantages appliqués par Automatisations → SENGA Plus). Tarifs : montants entiers jamais négatifs, coefficients entre 0,5 et 5. Codes promo : 1 à 100 %, montant positif, pas de doublon. Règles plateforme : aucune valeur négative.
- **Listes Planifiées, Déménagements, Locations, Covoiturage** : toutes les demandes encore à traiter sont toujours affichées (les plus proches d'abord pour les planifiées), puis les dernières terminées.
- Les courses **Pool** apparaissent dans **Courses** (badge / type partagé) ; le covoiturage planifié reste dans **Covoiturage**.

### Validation du type d'engin

Pour les véhicules **VIP**, **Confort** ou autres catégories réglementées :

1. **Chauffeurs → Détail** → section véhicule.
2. **Approuver** ou **Rejeter** le type d'engin. Le **SUPER_ADMIN**, l'**ADMIN** et l'**admin ville** peuvent aussi corriger la catégorie (Moto-taxi, Standard, Confort, VIP) avant de valider. L'admin ville ne le fait que pour un chauffeur de sa ville.
3. Tant que le type n'est pas **APPROVED**, le chauffeur ne peut pas recevoir de missions (`canOperate` bloqué).
4. La fiche montre **toutes les photos de l'engin** (jusqu'à 5) : vérifiez qu'elles correspondent à la catégorie et au volume déclarés.
5. **Places passagers** : corrigez le nombre si besoin, ou revenez à la valeur par défaut de la catégorie.
6. **Volume utile** (utilitaire 1 à 25 m³, camion 5 à 100 m³) : corrigez-le ou effacez-le. Seuls les déménagements qui tiennent dans ce volume sont proposés au chauffeur ; un volume non déclaré reste accepté mais doit être vérifié à la main.

### Services SENGA — nombre de passagers et gamme Familiale

**Nombre de places par gamme** (Administrateur et Super admin) : maximum de passagers en Standard / Confort / VIP, minimum et maximum de places Familiale, maximum de places Tricycle (ex. 4 ou 5 pour les grands tricycles). Les déclarations des chauffeurs, l'envoi des courses et le choix du nombre de passagers suivent ces valeurs ; les apps les appliquent à leur prochaine ouverture.

- **Activer le choix du nombre de passagers** : le passager indique combien de personnes voyagent ; seules les voitures avec assez de places reçoivent la course. Désactivé, chaque course compte pour 1 passager.
- **Gamme Familiale** (par défaut 5–8 places) : affiche la gamme dans l'app passager ; Standard, Confort et VIP sont alors limités au maximum voiture (4 par défaut). N'activez qu'avec des véhicules Familiale validés. Tarif : **Tarifs → Familiale**.
- **Gamme Tricycle** (par défaut 1–3 places) : affiche la gamme Tricycle (tricycle à passagers) dans l'app passager. Activez-la ville par ville une fois assez de tricycles validés (10 à 20 conseillés). Tarif de départ ≈ Standard − 30 % : **Tarifs → Tricycle**. Les **tripoteurs** (marchandises) n'en dépendent pas : ils reçoivent colis, commissions et déménagements « camionnette » dès la validation de leur type d'engin.

## Plateformes externes (super admin)

**Système → Plateformes externes** : la liste de tous les services extérieurs utilisés par SENGA (Render, Supabase, GitHub, domaine, hub AfriSoft Pay, Apple, Google Play, SerdiPay et opérateurs Mobile Money, Firebase, SMS, e-mail, Mapbox, OpenStreetMap, Claude, OpenAI, Document AI, Smile ID, connexions Google et Apple, Sentry). Pour chacun : à quoi il sert, son état sur les serveurs (configuré, incomplet, non configuré — les clés ne sont jamais affichées), le lien vers la console du fournisseur, les réglages correspondants dans l'admin et la prochaine échéance de paiement.

## Automatisations (super admin)

**Système → Automatisations** : chaque tâche automatique a son interrupteur et ses réglages.
- **Rapport quotidien** : résumé de la veille dans la cloche de l'admin, à l'heure choisie (Kinshasa).
- **Alertes d'anomalie** : toutes les heures, par ville, si les annulations dépassent le seuil ou si des passagers restent sans chauffeur.
- **Rappels de documents chauffeurs** : avant l'expiration du permis, de l'assurance, du contrôle technique et de la vignette (30, 7 et 1 jours par défaut ; SMS à partir de 7 jours).
- **Bonus chauffeurs** (désactivé par défaut, payé par SENGA) : prime pour un nombre de missions dans la journée, deux paliers possibles, versée la nuit suivante.
- **Carte de la demande** : « Zones de demande » dans SENGA Driver (demandes des N dernières minutes).
- **Parrainage** (désactivé par défaut, payé par SENGA) : crédit au parrain et au filleul après la première course ou livraison du filleul ; plafond de filleuls récompensés par parrain.
- **SENGA Plus** (désactivé par défaut) : applique les avantages des plans — réduction du passager (payée par SENGA), commission réduite du chauffeur abonné, priorité dans la répartition, rappel et renouvellement automatique depuis le portefeuille. Le prix payé (souscription et renouvellement) est versé au portefeuille SENGA (Trésorerie) ; il n'est pas retirable par l'abonné. Résilier arrête le renouvellement : les avantages restent actifs jusqu'à la fin du mois déjà payé.
- **Comptes entreprises** (désactivé par défaut) : **Portefeuille → Comptes entreprises** pour créer l'entreprise, son plafond et ses membres (par téléphone), voir le relevé du mois et enregistrer ses règlements. Les membres voient « Payé par … » au paiement de leurs courses.
- **Vérification du visage** (désactivée par défaut) : selfie quotidienne du chauffeur comparée par l'IA à sa photo validée ; visage différent = refus + alerte. Option : bloquer le passage en ligne tant que la selfie du jour n'est pas faite.
- **Trajet anormal** : arrêt prolongé ou grand détour pendant une course → « Tout va bien ? » au passager (avec SOS) et alerte à l'équipe.
- **Qualité des chauffeurs** : alerte (et suspension automatique en option) sous un seuil de moyenne sur les N dernières notes ; liste des chauffeurs suspendus avec bouton « Débloquer ».
- **Résumé des erreurs (Sentry)** (désactivé par défaut) : chaque matin, les erreurs des applications des dernières 24 h dans la cloche. Ajoutez la variable `SENTRY_READ_TOKEN` (jeton Sentry en lecture seule, créé par vous) au service ride sur Render.
- **Tâches GitHub** (hors interrupteurs de l'admin) : sauvegarde chiffrée nocturne de chaque base (30 jours) avec essai de restauration le 1er du mois — secrets `BACKUP_DATABASE_URLS` et `BACKUP_PASSPHRASE` à créer par vous ; suivi quotidien de la validation iOS (ticket GitHub quand une app est validée, aucune soumission automatique) ; course complète jouée en pré-production à chaque mise en production.
- **Suivi des dettes espèces** : rappel quotidien aux chauffeurs qui doivent des espèces ; option pour suspendre leurs missions au-delà de N jours (0 = jamais).

## Opérations (lecture + mise à jour)

Les modules **Locations**, **Déménagements**, **Covoiturage** et **Livraisons** affichent des demandes créées par les apps mobiles. L'admin peut :

- **Consulter** la liste et ouvrir le **Détail**
- **Modifier le statut** (ex. PENDING → ASSIGNED → COMPLETED)
- **Assigner un chauffeur** (livraisons ERRAND, déménagements)
- **Déménagements** : à la création, la demande est proposée aux chauffeurs **en ligne** de la même ville dont l'engin convient (camionnette/15 m³ : utilitaire ou camion ; 30/50 m³ : camion) et dont le volume déclaré suffit. Le premier qui accepte l'obtient. Si personne n'accepte, assignez à la main : la liste ne montre que les chauffeurs éligibles, avec leur volume en m³.
- **Annuler** une demande en cours

Il n'est pas nécessaire de **créer** ces enregistrements depuis l'admin : ils proviennent des passagers/chauffeurs.

## Comptes suspendus

Si un chauffeur ou passager ne peut plus se connecter (« Compte suspendu »), allez dans **Utilisateurs** → modifier le statut **ACTIVE**.

## Comptes de démonstration (développement)

| Téléphone | Rôle |
|-----------|------|
| `+243900000001` | SUPER_ADMIN |
| `+243900000002` | ADMIN |
| `+243900000003` | SUPPORT |
| `+243900000004` | FINANCE |
| `+243900000005` | CONTENT |

Voir [RBAC_TESTING.md](../RBAC_TESTING.md) pour les scénarios de test par rôle.

## Croissance (Automatisations → Croissance)

Cinq interrupteurs, tous désactivés au départ :

- **Le passager propose son prix** : minimum et maximum en % du prix SENGA (par défaut 80 % – 150 %). Le passager peut augmenter son offre tant qu'aucun chauffeur n'a accepté.
- **Pourboire** : trois montants proposés et un maximum. Payé depuis le portefeuille du passager, 100 % au chauffeur.
- **Chauffeurs favoris** : nombre de tours de recherche réservés aux favoris (par défaut 1), puis tous les chauffeurs.
- **Chauffeure femme** : la passagère déclare son genre dans son profil ; le genre des **chauffeurs** est saisi par l'équipe dans **Utilisateurs → fiche → Genre**, après vérification de la pièce d'identité (un chauffeur ne peut pas le changer lui-même).
- **Points de fidélité** : points par 1 000 FC payés, nombre de points à échanger et crédit obtenu. **Coûte de l'argent à SENGA** (crédit payé par le portefeuille SENGA).
- **Mode famille** : commande pour une autre personne (nom + téléphone, SMS de suivi).
- **Assurance trajet** : prix par course et nom de l'assureur ; montant versé au portefeuille SENGA, à reverser à l'assureur. À activer seulement après un accord avec un assureur.
- **Destination chauffeur** : utilisations par jour et rayon (km) ; 3 heures par utilisation.
- **Réservation par USSD** : demande un contrat avec un agrégateur USSD ; adresse de rappel `https://api.afri-soft.com/api/public/booking/ussd?key=…` et variable `USSD_WEBHOOK_KEY` (service ride).
- **Réservation par WhatsApp** : demande un compte WhatsApp Business (Meta) ; webhook `https://api.afri-soft.com/api/public/booking/whatsapp`, variables `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, `WHATSAPP_VERIFY_TOKEN`, `WHATSAPP_APP_SECRET` (service ride).

## Automatisations (lot 6)

- **Gagner plus de courses** : sauver les demandes sans chauffeur (conseils + prime facultative), appeler les chauffeurs hors ligne là où les clients attendent, relancer les réservations abandonnées, réveiller les clients / chauffeurs inactifs (crédit facultatif), pluie (Open-Meteo) et événements (une ligne « Ville;Libellé;début;fin;multiplicateur »).
- **Protéger l'argent** : détection de fraude (suspension facultative), contrôle nocturne des recharges non créditées, panne d'opérateur Mobile Money (avertissement dans l'app + alerte).
- **Moins de travail** : dédommagement automatique, ticket sur mauvaise note (Alertes staff), relance des dossiers chauffeurs, paiement hebdomadaire des chauffeurs volontaires (vers leur propre numéro seulement), relevés mensuels, rappel d'entretien.
- Tout est **désactivé** au départ ; les options qui coûtent de l'argent sont signalées.

## Sombela nga Courant (courant prépayé Enka)

Le client paie son courant dans l'app ; un agent SENGA l'achète et lui envoie le code de recharge.

### Créer un agent

Utilisateurs → compte staff (rôle Support) → cocher seulement **« Sombela nga Courant — traiter les commandes (agent Enka) »**.

**Agents par ville (Beni, Butembo…)** : dans **Courant Enka → Réglages → Agents**, choisissez les **villes servies** (l'app prend la ville où se trouve le client, d'après sa position ; sans position, il la choisit) et la **ville de chaque agent**, puis **Enregistrer**. Un agent rattaché à une ville ne voit que les commandes de sa ville (plus celles passées depuis une ancienne version de l'app, sans ville). Un agent sans ville, et le responsable, voient toutes les commandes. En haut de sa page, l'agent voit « Vous recevez les commandes de … ».

### Traiter les commandes (agent)

1. Ouvrez **Sombela nga Courant**. L'onglet **À traiter** liste les commandes payées, la plus ancienne en premier (un bandeau signale les nouvelles).
2. Avec plusieurs agents, touchez **Prendre** avant d'aller au guichet : la commande vous est réservée. **Rendre** la remet dans la file.
3. Achetez le courant (compteur, nom du titulaire et montant **en $** sont affichés, avec la monnaie payée par le client), puis touchez **Acheté** et prenez la **photo du reçu** : le **code de recharge est lu automatiquement** et pré-rempli (avec une alerte si le compteur ou le montant du reçu ne correspond pas). **Comparez-le avec le reçu** avant d'envoyer ; s'il n'est pas lu, saisissez-le. Le client reçoit le code par notification, dans l'app et par SMS.
   - **SMS non parti** (crédit SMS épuisé…) : la commande l'indique. Le client a quand même le code dans l'app ; sinon touchez **Envoyer par WhatsApp** (message prêt) ou **Renvoyer le SMS** quand le crédit est rechargé.
    - **Renvoyer le SMS** est aussi disponible sur toute commande terminée (client qui a perdu le SMS, test de l'envoi). La commande indique si le SMS du code est parti.
    - **Le client a-t-il son code ?** La commande terminée affiche l'heure où le SMS a été **accepté par l'opérateur** (et le nombre d'envois) — l'opérateur ne confirme pas l'arrivée sur le téléphone. La preuve sûre est la ligne verte **« Code vu par le client dans l'app le … »**, notée dès que le client ouvre sa commande dans SENGA. Sans elle, appelez le client ou renvoyez le SMS.
   - **Alerte sonore** : en haut de **Sombela nga Courant**, touchez **Activer le son** (le navigateur l'exige une fois). Ensuite, un son et un avis « Nouvelle commande de courant » ou « Nouveau message d'un client » arrivent dans les 30 secondes, quel que soit l'onglet ouvert, même si la page est en arrière-plan (gardez-la ouverte). Le son se répète jusqu'à « J'ai vu ». Le bouton 🔔 / 🔇 coupe ou remet le son.
   - **Transférer à…** (super admin, admin) : sur une commande payée ou prise, ce bouton la donne à un agent Enka précis, de n'importe quelle ville (agent absent, ville sans agent disponible). L'agent choisi la retrouve dans **Mes commandes**, avec le son « Commande de courant transférée ». Le transfert est noté dans l'audit.
   - **📊 Par ville** (super admin, admin) : pour une période (ce mois par défaut, **Mois dernier** ou des dates au choix), chaque ville avec ses commandes terminées et remboursées, le courant vendu, les frais SENGA, la part des agents et le **gain SENGA** (frais − part des agents). La ville qui rapporte le plus est en tête.
   - **Chat avec le client** : le bouton **Discuter avec le client** sur la commande ouvre le chat (texte et photos), de la commande payée jusqu'à 48 h après la fin. Un message du client non lu apparaît en rouge sur la commande et dans l'onglet **Messages clients**. Le client voit « Agent SENGA », pas votre nom, et reçoit une notification à chaque réponse.
   - **Photos** (reçu, photos du chat) : cliquez dessus pour les ouvrir en grand ; cliquez encore pour zoomer, Échap ou ✕ pour fermer.
   - **Historique** : les commandes passées, terminées ou remboursées, entre deux dates (les 30 derniers jours par défaut). L'agent rattaché à une ville voit celles de sa ville.
4. Photo oubliée : **Ajouter la photo** sur la commande terminée.
5. Achat impossible (compteur inconnu…) : **Impossible** + la raison. Le client est **remboursé automatiquement** sur son portefeuille SENGA (en FC, au taux de sa commande s'il a payé en $).
6. Le **point de caisse du jour** est en haut : commandes achetées au guichet, reste de l'avance de caisse ou montant à rembourser à l'agent.

### Retirer les dollars encaissés (super admin)

Les clients qui paient en $ remplissent le **solde USD SerdiPay**, réparti par opérateur (M-Pesa, Airtel, Orange). Ce solde n'est pas dans la trésorerie SENGA en FC. Pour le retirer : **Portefeuille → Retirer des dollars (solde USD SerdiPay)**. Choisissez l'opérateur, le numéro de la société et le montant (1 à 5 000 $, centimes acceptés), puis confirmez. Il faut assez de dollars chez **cet** opérateur, frais compris. **Actualiser le statut** montre si SerdiPay a envoyé l'argent. Chaque retrait est inscrit au journal d'audit.

**Recharges du portefeuille** (menu Portefeuille, super admin seulement) : toutes les recharges Mobile Money des portefeuilles (clients, chauffeurs, partenaires, trésorerie). Filtres : période (Aujourd'hui, Hier, 7 jours, 30 jours, Ce mois, Tout, ou dates Du / Au), statut (réussie, en attente, échouée, annulée par l'utilisateur), opérateur, utilisateur (nom, téléphone ou ID SENGA) et montant min / max. Les quatre cases du haut donnent le total et le nombre par statut pour ces filtres (cliquez une case pour filtrer). Cliquez une ligne pour le détail : date et heure de Kinshasa, compte, type de compte, montant, opérateur, référence, solde actuel.

**Dollars reçus** (Portefeuille, super admin) : total payé en $ par les clients, total retiré depuis SENGA, et le reste estimé. C'est un calcul SENGA : les frais de retrait SerdiPay et les opérations faites directement chez SerdiPay n'y sont pas ; le solde exact est dans l'espace SerdiPay.

### Réglages (droit « Sombela nga Courant — réglages »)

**Courant Enka → Réglages** :

- **Service ouvert aux clients** (fermé par défaut) et **emplacement de la tuile** : dans « Livraisons » (défaut) ou sur l'accueil.
- **Taux Enka du dollar** (FC pour 1 $) : à recopier depuis le guichet Enka à chaque changement. Tant qu'il n'est pas réglé, le service reste fermé aux clients. Un bandeau avertit quand il a plus de 7 jours. Chaque commande garde le taux du moment où elle est passée.
- **1. Frais SENGA** : montant fixe en $ (0,50 $ par défaut), pourcentage ou gratuit (un exemple de prix s'affiche, en $ et en FC).
- **2. Montant** minimum et maximum, en $ (5 $ à 500 $ par défaut). Le client peut payer en FC (portefeuille ou Mobile Money) ou en $ (Mobile Money seulement).
- **3. Horaires du guichet** (jours, heures) et ce qui se passe hors horaires : accepter (traité à l'ouverture) ou refuser.
- **4. Agents** : plusieurs (chacun prend sa commande) ou un seul.
- **5. Rémunération de l'agent** : salaire hors app, ou part des frais versée sur son portefeuille.
- **6. Argent pour acheter** : avance de caisse confiée chaque jour, ou l'agent avance et SENGA rembourse.
- **7. Recharge par SENGA (compte revendeur Enka)** : voir ci-dessous. Le droit « réglages » permet aussi de traiter une commande prise par un autre agent.

### Recharge par SENGA (après l'accord avec Enka)

Désactivée par défaut : tant qu'elle est éteinte, les agents achètent au guichet comme d'habitude.

- **Solde SENGA chez Enka** (droit « Sombela nga Courant — solde SENGA chez Enka ») : enregistrez chaque **achat de crédit** fait chez Enka (montant, note, photo du reçu) ; faites une **correction** (motif obligatoire) pour coller au relevé Enka. Le solde, l'alerte de seuil et le **relevé du mois** (imprimable) sont sur cette page.
- **Mode portail revendeur** : l'agent génère le code sur le portail Enka de SENGA. En envoyant le code, il choisit **Portail revendeur SENGA** (proposé quand le solde suffit) ou **Guichet Enka**. Les ventes du portail sont déduites du solde et ne comptent pas dans le point de caisse de l'agent.
- **Mode automatique** : le code est demandé à Enka sans agent, dès le paiement. Il ne fonctionne qu'une fois la connexion Enka branchée (la page Réglages l'indique). Si le solde ne suffit pas ou si Enka ne répond pas, la commande revient aux agents.
- Un solde **négatif** signale un écart : comparez avec le relevé Enka et corrigez.

## Avances chez les partenaires

SENGA dépose de l'argent chez certains partenaires (restaurants, magasins). Chaque commande livrée de ce partenaire est payée sur ce solde au lieu d'être versée sur son portefeuille. Les autres partenaires sont payés normalement.

Droits : **« Avances chez les partenaires — voir les soldes »** (lecture) et **« — enregistrer dépôts et corrections »** (gestion).

1. **Avances chez les partenaires → Ouvrir une avance** : choisissez le partenaire, le **seuil d'alerte** et la **limite négative** (jusqu'où une commande est encore payée sur l'avance quand le solde est épuisé ; au-delà, le partenaire est payé normalement).
2. **Dépôt** : montant, moyen (espèces, Mobile Money, virement…), note et photo du reçu signé. Un double clic n'enregistre qu'une fois. ⚠️ La **note** est visible par le partenaire ; le moyen, la photo et le nom de l'employé ne le sont pas.
   - Le partenaire doit **confirmer** chaque dépôt dans son portail (« J'ai reçu ») ou le **contester** avec un motif. Le dépôt affiche « En attente de confirmation », « Reçu confirmé » (avec la date) ou « Contesté : motif ». La liste signale les dépôts non confirmés et contestés. Le solde compte le dépôt dès son enregistrement : en cas de contestation, vérifiez et faites une **correction** si besoin ; le partenaire peut ensuite confirmer.
3. Chaque commande retire le **prix partenaire** du solde. En espèces, le livreur rapporte l'argent à SENGA au lieu de le donner au partenaire.
4. **Reprise** (argent récupéré, plafonnée au solde) et **correction** (motif obligatoire).
5. La liste montre le solde de chaque partenaire, ceux sous le seuil et ce que SENGA doit aux partenaires en négatif. Le détail donne le **relevé du mois** imprimable.
6. Décochez **Activée** pour mettre une avance en pause : le partenaire est payé normalement et le solde reste intact.
7. Le partenaire voit son solde et son relevé dans son portail (**Revenus**).
8. **Enka (Sombela nga Courant)** apparaît aussi en haut de la page : c'est le crédit courant que SENGA achète d'avance chez Enka, déduit à chaque code envoyé à un client. Son solde est compté dans les totaux. Cliquez dessus pour ouvrir le relevé complet (**Courant Enka → Solde SENGA chez Enka**), où se font les achats de crédit et les corrections. Visible par le super admin et l'admin.
