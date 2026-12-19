# Boutique + module de paiement intégré

Application e-commerce complète, de la vitrine au back-office, avec un **module de paiement multi-prestataires** :

| Moyen de paiement | Pour qui | Statut |
|---|---|---|
| **CinetPay** | Mobile Money : Orange Money, MTN, Moov, Wave… et cartes (zones FCFA) | Prêt, il suffit d'ajouter vos clés |
| **Passerelle de test intégrée** | Développement, démos, recette | Prête à l'emploi, sans clé |
| **Stripe Checkout** | Carte bancaire, Apple Pay, Google Pay (pays couverts par Stripe) | Prêt, il suffit d'ajouter vos clés |

La boutique est en **francs CFA** par défaut (XOF, Côte d'Ivoire ; XAF possible), avec **e-mails de confirmation** de commande et un guide de **mise en ligne** : [DEPLOIEMENT.md](DEPLOIEMENT.md).

[![Déployer sur Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/zwendlassidacedric-gif/boutique-paiement)

Le bouton crée la boutique sur Render à partir de `render.yaml`. Render demande alors le mot de passe d'administration, l'adresse Gmail et son mot de passe d'application, et les clés CinetPay. Le détail est dans [DEPLOIEMENT.md](DEPLOIEMENT.md), section 4.

Stack : **Node.js 22 + Express 5 + SQLite** (module `node:sqlite` intégré à Node, aucune base à installer) et un front en HTML/CSS/JS sans étape de compilation. Trois dépendances : `express`, `stripe` et `nodemailer`.

---

## Démarrage rapide

```bash
npm install
cp .env.example .env      # facultatif en développement
npm start                 # ou : npm run dev (rechargement automatique)
```

| URL | Rôle |
|---|---|
| http://localhost:3000 | Boutique |
| http://localhost:3000/admin/ | Administration (mot de passe de dev : `admin`) |

Huit produits de démonstration sont créés au premier démarrage (`SEED_DEMO=false` pour s'en passer), avec des prix en F CFA. Livraison : 2 000 F CFA, offerte dès 40 000 F CFA.

En développement, sans serveur d'envoi configuré, les e-mails sont écrits dans `data/emails/` : ouvrez-les dans un navigateur pour les relire. `npm run verifier` résume la configuration et signale ce qui manque.

### Tester un paiement

Ajoutez des articles au panier, puis cliquez sur **Passer au paiement** et choisissez **Paiement de test**.

| Carte de test | Résultat |
|---|---|
| `4242 4242 4242 4242` | Accepté (Visa) |
| `5555 5555 5555 4444` | Accepté (Mastercard) |
| `4000 0000 0000 0002` | Refusé par la banque |
| `4000 0000 0000 9995` | Fonds insuffisants |
| `4000 0000 0000 0069` | Carte expirée |

Pour les cartes : n'importe quelle date future et n'importe quel CVC à 3 chiffres.

**Mobile Money** : choisissez un opérateur et un numéro, puis saisissez le code `123456`. Un numéro qui se termine par `0000` simule un solde insuffisant.

### Démo autonome (sans serveur)

```bash
npm run demo
```

Cette commande produit `demo/dist/`, une version de la boutique qui tourne entièrement dans le navigateur. Elle reprend les vraies pages et le vrai code des montants, des contrôles et des e-mails, mais remplace le serveur par un serveur simulé en mémoire. On y trouve la boutique, le paiement de test (carte et Mobile Money), le suivi de commande, l'espace gérant (mot de passe `demo`) et une boîte de réception qui affiche les e-mails envoyés. Aucun paiement ni e-mail réel. Le dossier se dépose tel quel sur n'importe quel hébergement de fichiers statiques.

---

## Fonctionnalités

**Vitrine** : catalogue filtrable par catégorie, fiche produit, panier coulissant (conservé dans le navigateur), barre de progression vers la livraison offerte, formulaire de commande, page de suivi qui se met à jour toute seule. Le site est responsive et accessible : navigation au clavier, libellés ARIA, `prefers-reduced-motion` respecté.

**Paiement**
- Réservation du stock dès la commande, puis libération automatique si le paiement n'aboutit pas dans le délai (`ORDER_TTL_MINUTES`).
- Webhooks **signés et vérifiés**, traités de façon **idempotente** (un même événement reçu deux fois ne compte qu'une fois).
- **Rattrapage automatique** : si un webhook se perd, le statut est relu chez le prestataire quand le client consulte sa commande, ou par la tâche d'expiration.
- Contrôle du **montant et de la devise** reçus : une incohérence ne valide jamais la commande, elle déclenche une alerte.
- Paiement arrivé **après expiration** : accepté, stock repris, note d'alerte si le stock manque.
- Remboursement en un clic (passerelle de test et Stripe) ou « marqué remboursé » (CinetPay).

**E-mails** (Gmail, tout serveur SMTP, ou Brevo par API)
- Au paiement : confirmation au client (récapitulatif en F CFA, adresse, lien de suivi) et alerte « nouvelle commande » au gérant (`SHOP_NOTIFY_EMAIL`). Le gérant peut répondre directement au client.
- À l'expédition et au remboursement : avis au client.
- Envoi fiable : les e-mails sont enregistrés dans la même transaction que le paiement, puis envoyés avec relances automatiques (1 min, 5 min, 15 min, 1 h, 6 h). Un webhook rejoué n'envoie jamais de doublon, et une panne d'e-mail ne bloque jamais une commande.
- Dans l'administration : historique par commande, aperçu, renvoi, et bouton d'e-mail de test.

**Francs CFA** : montants entiers (pas de centimes), prix et frais de port obligatoirement multiples de 5 (exigence Mobile Money). Les 14 pays de la zone CFA s'affichent en tête du formulaire, avec l'indicatif téléphonique adapté. Changer de devise sur une base existante est refusé, car les prix deviendraient faux.

**Administration** : tableau de bord (chiffre d'affaires, panier moyen, graphique sur 14 jours, stock faible, état des e-mails), liste et recherche des commandes, détail avec l'historique des paiements et des webhooks reçus, expédition, remboursement, vérification manuelle d'un paiement, gestion des produits.

---

## Architecture

```
src/
├── server.js              Démarrage, tâche d'expiration, arrêt propre
├── app.js                 Assemblage Express (injection de dépendances → testable)
├── config.js              Variables d'environnement + garde-fous de production
├── db.js                  Schéma SQLite, migrations, transactions, données de démo
├── money.js               Montants en unités mineures entières (jamais de flottants)
├── security.js            En-têtes CSP, limitation de débit, session admin signée, anti-CSRF
├── validation.js          Validation des saisies
├── mail/
│   ├── mailer.js          File d'envoi (outbox transactionnelle), relances, renvoi
│   ├── templates.js       Modèles HTML + texte (français, données échappées)
│   └── transports.js      SMTP/Gmail (nodemailer), Brevo (API), dossier local
├── services/
│   ├── catalog.js         Produits
│   ├── orders.js          Commandes, réservation et libération du stock
│   └── payments.js        Orchestrateur : machine à états, webhooks, synchronisation
├── providers/             Un adaptateur par prestataire (même interface)
│   ├── sandbox.js         Passerelle de test (page hébergée, HMAC, relances)
│   ├── stripe.js
│   └── cinetpay.js
└── routes/                shop (API publique), webhooks, admin, sandbox
public/                    Vitrine, paiement, suivi, administration, page de la passerelle de test
scripts/                   verifier.js (contrôle de configuration), sauvegarde.js
deploy/                    Caddyfile (HTTPS automatique), script de démarrage Docker
test/                      38 tests d’intégration (node:test)
render.yaml                Déploiement Render en un clic (Blueprint)
docker-compose.yml         Déploiement sur VPS : boutique + Caddy
```

### Déroulement d'un paiement

```mermaid
sequenceDiagram
    participant C as Client
    participant B as Boutique (serveur)
    participant P as Prestataire
    C->>B: POST /api/checkout (articles + coordonnées)
    B->>B: Prix relus en base, stock réservé, commande « en attente »
    B->>P: Création de la session de paiement
    P-->>B: URL de paiement
    B-->>C: Redirection vers la page du prestataire
    C->>P: Saisie carte / Mobile Money
    P->>B: Webhook signé (POST /webhooks/:prestataire)
    B->>B: Signature vérifiée, événement dédoublonné, montant contrôlé, commande « payée »
    P-->>C: Retour sur /commande?id=…
    C->>B: GET /api/orders/:id (relit le statut chez le prestataire si besoin)
```

### Ajouter un prestataire (PayPal, Flutterwave, FedaPay, Wave…)

Créez un fichier dans `src/providers/` (par exemple `paypal.js`) qui expose cette interface, puis enregistrez-le dans `src/providers/index.js` :

```js
{
  name, label, description,
  supportsCurrency(currency),                              // true / false
  async createCheckout({ order, items, payment, urls }),   // → { providerRef, checkoutUrl }
  async parseWebhook({ rawBody, headers }),                // → [événements normalisés] ; VÉRIFIE la signature
  async retrieveStatus(payment),                           // facultatif : rattrapage
  async expireCheckout(payment),                           // facultatif
  async refund(payment),                                   // facultatif
}
```

Un événement normalisé a la forme `{ id, type, providerRef, amount?, currency?, methodDetails? }`, avec `type` ∈ `succeeded | failed | cancelled | expired | refunded | pending`. Tout le reste (idempotence, stock, contrôle du montant, états) est géré par `services/payments.js`.

---

## Sécurité

- **Aucune donnée de carte sur vos serveurs** avec Stripe et CinetPay : la saisie se fait sur leur page hébergée (périmètre PCI-DSS minimal, SAQ A). La passerelle de test, elle, ne conserve que la marque et les 4 derniers chiffres.
- **Les prix sont toujours calculés côté serveur** : le client n'envoie que des identifiants et des quantités.
- Les webhooks sont **signés** : HMAC-SHA256 horodaté pour la passerelle de test, signature Stripe vérifiée par le SDK. Pour CinetPay, la notification n'est jamais crue sur parole : le statut est relu via l'API authentifiée.
- Les commandes ont des identifiants **UUID non devinables**.
- **Content-Security-Policy stricte** (aucun script ni style inline), `X-Frame-Options`, `nosniff`, et HSTS en production.
- Admin : cookie **HttpOnly + SameSite=Strict** signé HMAC, comparaison du mot de passe en temps constant, **limitation des tentatives**, contrôle de l'`Origin` et JSON obligatoire (anti-CSRF).
- Rendu côté navigateur via `textContent` uniquement, ce qui empêche toute injection HTML.
- La production **refuse de démarrer** sans mot de passe d'au moins 12 caractères, sans `SESSION_SECRET` ou sans `BASE_URL` en HTTPS. Le mode test y est désactivé par défaut.
- E-mails : toutes les données client sont échappées dans les modèles ; l'aperçu admin est servi avec une CSP qui interdit tout script. Les secrets (mot de passe SMTP, clé Brevo) ne sont jamais affichés, ni dans les journaux ni par `npm run verifier`.

---

## Mise en production

Le guide pas à pas est dans **[DEPLOIEMENT.md](DEPLOIEMENT.md)** : GitHub, Render (Blueprint `render.yaml`), mot de passe d'application Gmail, CinetPay, nom de domaine, sauvegardes, et les variantes Brevo, Railway et VPS Docker.

En bref :
- **Render** : *New → Blueprint* sur votre dépôt. Offre Starter nécessaire pour le disque persistant et le SMTP. L'adresse publique et le proxy sont détectés automatiquement.
- **VPS** : `docker compose up -d --build`, avec `DOMAIN=…` dans `.env`. Caddy fournit le HTTPS.
- **Sauvegardes** : `npm run sauvegarde` produit une copie cohérente de la base, même boutique ouverte.
- **Stripe** : endpoint de webhook `https://votre-domaine/webhooks/stripe` (événements `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` et `checkout.session.expired`), secret `whsec_…` dans `STRIPE_WEBHOOK_SECRET`. En local : `stripe listen --forward-to localhost:3000/webhooks/stripe`.

---

## API

| Méthode | Route | Description |
|---|---|---|
| GET | `/api/config` | Nom, devise, livraison, moyens de paiement disponibles |
| GET | `/api/products` · `/api/products/:slug` | Catalogue |
| POST | `/api/checkout` | `{ items: [{productId, quantity}], customer: {...}, provider }` → `{ orderId, reference, checkoutUrl }` |
| GET | `/api/orders/:id` | Statut public d'une commande |
| POST | `/webhooks/:provider` | Notifications des prestataires |
| — | `/admin/api/*` | Connexion, statistiques, commandes (`ship`, `refund`, `sync`), CRUD produits |
| — | `/admin/api/emails/*` | Aperçu (`:id/preview`), renvoi (`:id/resend`), e-mail de test (`test`) |
| GET | `/health` | Sonde de disponibilité |

## Tests

```bash
npm test
```

Les 38 tests d’intégration couvrent :
- le parcours complet et les refus de carte ;
- le Mobile Money avec code OTP ;
- l'annulation ;
- les prix forcés côté client ;
- le stock (insuffisant, rupture, libération, reprise) ;
- les signatures falsifiées ou expirées, les rejeux, les montants incohérents ;
- les webhooks perdus et l'expiration ;
- l'authentification et l'anti-CSRF de l'admin ;
- les remboursements et les statistiques ;
- les adaptateurs Stripe et CinetPay (réseau simulé) ;
- les garde-fous de production ;
- les e-mails : confirmation et alerte gérant, absence de doublon au rejeu, relances puis abandon, renvoi depuis l’admin, modèle défaillant sans effet sur le paiement, expédition et remboursement, échappement des données, Brevo (réseau simulé), dossier local ;
- le franc CFA : valeurs par défaut, multiples de 5, parcours Mobile Money, verrou de devise ;
- la détection de l'hébergeur (Render, Railway) et la configuration Gmail.

## Limites connues

- Les adaptateurs **Stripe, CinetPay et Brevo sont testés avec des réponses simulées**, pas contre les vraies API. L'envoi SMTP a été vérifié contre un serveur SMTP local, pas contre Gmail. Faites un essai réel de chaque service avant d'ouvrir (liste de contrôle dans DEPLOIEMENT.md).
- **Une seule instance** : la limitation de débit est en mémoire et la base est SQLite. Pour plusieurs serveurs, passez à Redis + PostgreSQL.
- Pas encore de **TVA détaillée**, de **codes promo**, de **remboursement partiel** ni de **pages légales** (CGV, mentions légales).
- Pas d'e-mail de « panier abandonné » ni de suivi de colis chez un transporteur.
