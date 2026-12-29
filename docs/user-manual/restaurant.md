# SENGA Business (portail partenaire)

Portail web : [sengapartner.afri-soft.com](https://sengapartner.afri-soft.com)

> Ancien URL `restaurant.afri-soft.com` : redirection 301 vers le domaine ci-dessus.

Le portail **SENGA Business** sert les partenaires **restaurant**, **supermarché**, **pharmacie** et **boutique**. L’interface (menus, libellés, pages) s’adapte au type de commerce (`commerceType`).

## Connexion et PIN

1. Ouvrez [sengapartner.afri-soft.com](https://sengapartner.afri-soft.com).
2. Saisissez votre **téléphone +243 ou e-mail**, puis le **Code PIN (reçu par e-mail / SMS)** — 6 chiffres.
3. Première visite : après connexion, l’écran d’onboarding demande de **choisir le type de commerce**, puis le nom, l’adresse et le GPS. Ensuite → **Mon dossier** (KYC).
4. Après **Approuver** dans l’admin KYC, le PIN part par SMS et/ou e-mail. Un compte déjà lié à Google peut aussi se connecter avec ce PIN.
5. Si l’e-mail n’est pas dans la boîte, ouvrez **Spam**. L’admin n’a que la preuve SMTP (accepté), pas l’arrivée Gmail.

## Manuel dans le portail

**Aide → Manuel utilisateur**, ou le menu **Manuel utilisateur**.

## Types de commerce

| Type | Ce que voit le partenaire | Côté passager (app SENGA) |
|------|---------------------------|---------------------------|
| **Restaurant** | Menu (plats, tailles, options) | Filtre Restaurants, menu avec tailles/options |
| **Supermarché** | Catalogue, Stock, Restrictions | Filtre Supermarchés, catalogue produits |
| **Pharmacie** | Catalogue, Stock, Restrictions (ordonnance) | Filtre Pharmacies ; mention ordonnance si requis |
| **Boutique** | Catalogue, Stock, Restrictions (âge) | Filtre Boutiques |

**Quand le type est choisi :**
1. **Par le partenaire** à la première configuration (onboarding SENGA Business), ou plus tard dans **Paramètres → Type de commerce**.
2. **Par l’admin** à la création / édition du magasin (console → **Restaurants**), si besoin de corriger.

Après un changement de type, rechargez le portail : la navigation (Menu / Catalogue / Stock / Restrictions) se met à jour.
## Menu (restaurants)

1. Ouvrez **Menu**.
2. Ajoutez un plat : nom, prix en **CDF**, description, photo.
3. Optionnel : **tailles** (ex. Petite / Grande avec prix) et **groupes d’options** (ex. extras).
4. Publiez pour que les articles apparaissent dans l’app passager.

**Importer un menu papier (IA)** : dans **Menu**, bloc « Importer depuis une photo du menu (IA) », choisissez jusqu'à 3 photos du menu (de face, bien éclairé). Les plats et prix lus s'affichent dans un tableau : corrigez les noms et les prix, décochez ce que vous ne voulez pas, puis **Ajouter au menu**. Les lignes sans prix ne sont pas ajoutées. Si l'IA est indisponible, la saisie manuelle fonctionne comme avant.

**Avis clients** : dans **Avis**, **Suggérer (IA)** propose une réponse polie ; relisez-la et modifiez-la avant **Répondre**.

Le dossier KYC doit être validé avant de publier.

## Catalogue (supermarché, pharmacie, boutique)

1. Ouvrez **Catalogue**.
2. Créez des **catégories** (ex. Épicerie, Soins).
3. Ajoutez des **produits** : nom, prix CDF, catégorie, photo, description.
4. Pour une pharmacie : cochez **Ordonnance requise** si besoin.
5. Pour l’âge : cochez **Restriction d’âge** si le produit est réservé aux adultes.
6. **Publier le catalogue** — visible immédiatement côté passager après enregistrement.

## Taux du dollar

Dans **Paramètres → Taux du dollar**, fixez **votre propre taux** (FC pour 1 $, entre 500 et 20 000). Vos prix en dollars sont aussitôt convertis en francs à ce taux ; les commandes déjà passées gardent leur prix.

- Sans taux personnel, c'est le **taux SENGA** qui s'applique. **Revenir au taux SENGA** efface le vôtre.
- Pour vendre un plat ou un article en dollars, choisissez **Dollars américains ($)** dans **Monnaie du prix**. Les tailles et suppléments restent en francs.
- Vos prix saisis en francs ne changent pas.
- Si le client choisit de payer en dollars, le total en francs est reconverti au **taux SENGA** : le montant en $ peut donc différer un peu de votre prix.

## Stock

Disponible pour supermarché, pharmacie et boutique.

1. Ouvrez **Stock**.
2. Indiquez la quantité pour chaque produit (laissez vide = stock illimité).
3. Enregistrez. Un stock à **0** bloque l’ajout au panier côté passager.

## Restrictions

Disponible pour supermarché, pharmacie et boutique.

1. Ouvrez **Restrictions**.
2. Activez **âge minimum** et/ou **ordonnance** par produit.
3. Enregistrez. Le passager voit un avertissement et doit confirmer avant d’ajouter au panier.

## Exploitation quotidienne

- **Commandes** : préparer, suivre, accepter.
- **Remise au livreur** : donnez la commande au livreur, puis tapez dans **Commandes** le code à 4 chiffres affiché dans son application. Après **5 codes faux**, contactez SENGA. Si aucun code n’est demandé, il n’y a rien à taper.
- **Paramètres** : localisation du magasin, disponibilité. Les livraisons sont toujours assurées par les livreurs SENGA (pas de flotte partenaire).
- **Revenus** : encaissements en CDF. Si SENGA a déposé une **avance** chez vous, le bloc **Avance SENGA chez vous** y apparaît (voir ci-dessous).

Vous êtes payé à l’enlèvement. Le livreur SENGA est payé après le PIN client.

## Avance SENGA

Pour certains partenaires, SENGA dépose de l'argent à l'avance pour payer ses commandes.

- Dans **Revenus**, le bloc **Avance SENGA chez vous** affiche le **solde** restant, les dépôts et les commandes déduites du mois, et l'historique (bouton **Imprimer le relevé**).
- **Confirmer un dépôt** : quand SENGA vous remet de l'argent, le dépôt apparaît dans « Dépôts SENGA à confirmer ». Vérifiez le montant puis touchez **J'ai reçu**. Si le montant n'est pas le bon, touchez **Contester** et expliquez (ex. « reçu 400 000 FC, pas 500 000 ») : SENGA vous contacte. Une confirmation est définitive.
- Chaque commande livrée est payée sur ce solde (au prix partenaire) : elle n'arrive pas sur votre portefeuille SENGA, vous avez déjà reçu l'argent.
- Quand le solde est épuisé (au-delà de la limite fixée par SENGA), vos commandes sont de nouveau payées normalement.
- Le bloc n'apparaît pas si SENGA n'a pas d'avance chez vous.
