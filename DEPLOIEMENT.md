# Mettre la boutique en ligne

Ce guide part de zéro : code sur GitHub, hébergement sur **Render**, e-mails via **Gmail**, paiement Mobile Money via **CinetPay**. Comptez une heure la première fois.

Avant chaque mise en ligne, `npm run verifier` affiche la configuration (sans jamais montrer les secrets) et signale ce qui manque.

---

## 1. Ce qu'il faut prévoir

| Besoin | Service | Coût indicatif |
|---|---|---|
| Hébergement | Render, offre **Starter** | 7 $/mois |
| Stockage de la base | Disque persistant Render, 1 Go | environ 0,25 $/mois |
| E-mails | Gmail (mot de passe d'application) ou Brevo | gratuit |
| Paiement Mobile Money | CinetPay (compte marchand) | commission par transaction |
| Nom de domaine (facultatif) | votre registraire | variable |

**Pourquoi pas l'offre gratuite de Render ?** Elle n'a pas de disque persistant : la base (produits, commandes) serait effacée à chaque redémarrage. Elle bloque aussi l'envoi d'e-mails par SMTP (ports 465 et 587) et met le site en veille après 15 minutes sans visite. Elle ne convient qu'à une démonstration, avec Brevo pour les e-mails.
Sources : [offre gratuite Render](https://render.com/docs/free), [blocage SMTP](https://render.com/changelog/free-web-services-will-no-longer-allow-outbound-traffic-to-smtp-ports), [connexions sortantes](https://render.com/docs/outbound-connections), [tarifs](https://render.com/pricing).

---

## 2. Mettre le code sur GitHub

1. Créez un dépôt **privé** sur GitHub.
2. Envoyez-y le projet :
   ```bash
   git init
   git add .
   git commit -m "Boutique en ligne"
   git branch -M main
   git remote add origin https://github.com/VOTRE-COMPTE/VOTRE-DEPOT.git
   git push -u origin main
   ```
3. Vérifiez sur GitHub que le fichier `.env` **n'apparaît pas** (il est exclu par `.gitignore`). Il ne doit jamais être publié.

---

## 3. E-mails avec Gmail : créer un mot de passe d'application

Google refuse le mot de passe habituel du compte pour l'envoi automatique. Il faut un **mot de passe d'application** de 16 lettres :

1. Ouvrez [myaccount.google.com/security](https://myaccount.google.com/security) et activez la **Validation en deux étapes** (obligatoire).
2. Ouvrez [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords), donnez un nom (« Boutique ») et cliquez sur **Créer**.
3. Copiez les 16 lettres affichées : c'est la valeur de `SMTP_PASS` (les espaces sont acceptés, l'application les retire).

Ce mot de passe ne sert qu'à la boutique ; vous pouvez le révoquer à tout moment depuis la même page, sans toucher à votre mot de passe Gmail.

Réglages correspondants :

```
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465
SMTP_USER=votre.adresse@gmail.com
SMTP_PASS=les16lettres
MAIL_FROM=votre.adresse@gmail.com        # avec Gmail : la même adresse que SMTP_USER
SHOP_NOTIFY_EMAIL=votre.adresse@gmail.com  # reçoit l'alerte « nouvelle commande »
```

Gmail plafonne le nombre d'envois quotidiens d'un compte personnel. Si la boutique grandit, passez à Brevo (section 9) ou à Google Workspace (2 000 messages par jour, voir les [limites d'envoi Gmail](https://knowledge.workspace.google.com/admin/gmail/gmail-sending-limits-in-google-workspace)).

### Quels e-mails partent ?

| Moment | Destinataire | Contenu |
|---|---|---|
| Paiement confirmé | client | récapitulatif, montant en F CFA, adresse de livraison, lien « Suivre ma commande » |
| Paiement confirmé | `SHOP_NOTIFY_EMAIL` | articles à préparer, coordonnées du client, lien vers l'administration |
| « Marquer comme expédiée » | client | avis d'expédition |
| Remboursement | client | avis de remboursement |

Les e-mails sont enregistrés en base au moment du paiement, puis envoyés. En cas de panne (Gmail injoignable, mauvais mot de passe…), la boutique réessaie après 1 min, 5 min, 15 min, 1 h puis 6 h. Un webhook reçu deux fois n'envoie jamais deux e-mails. Dans l'administration, chaque commande liste ses e-mails, avec **Aperçu** et **Renvoyer**. Le tableau de bord a un bouton **Envoyer un test**.

---

## 4. Déployer sur Render

Le fichier `render.yaml` décrit tout le service (Blueprint).

1. Créez un compte sur [render.com](https://render.com) et ajoutez un moyen de paiement (offre Starter).
2. Cliquez sur ce bouton, qui ouvre Render avec ce dépôt et lit `render.yaml` :

   [![Déployer sur Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/zwendlassidacedric-gif/boutique-paiement)

   Autre possibilité : **New → Blueprint** dans Render, puis choisissez le dépôt.
3. Render demande les valeurs secrètes :
   - `SHOP_NAME` : le nom de votre boutique ;
   - `ADMIN_PASSWORD` : 12 caractères minimum, à garder pour vous ;
   - `MAIL_FROM`, `SMTP_USER` : votre adresse Gmail ;
   - `SMTP_PASS` : le mot de passe d'application (section 3) ;
   - `SHOP_NOTIFY_EMAIL` : l'adresse qui reçoit les nouvelles commandes ;
   - `CINETPAY_API_KEY`, `CINETPAY_SITE_ID` : à remplir maintenant ou plus tard (section 5) ;
   - `STRIPE_*` : laissez vide si vous n'utilisez pas Stripe.
   
   `SESSION_SECRET` et `SANDBOX_WEBHOOK_SECRET` sont générés automatiquement.
4. Cliquez sur **Apply**. Après quelques minutes, la boutique est en ligne à l'adresse que Render affiche en haut de la page du service, par exemple `https://boutique-a1b2.onrender.com` (utilisée ci-dessous). L'adresse est détectée automatiquement : pas besoin de `BASE_URL`.
5. Vérifications :
   - `https://boutique-a1b2.onrender.com/health` répond `{"status":"ok"}` ;
   - `https://boutique-a1b2.onrender.com/admin/` : connexion avec `ADMIN_PASSWORD` ;
   - tableau de bord, panneau **E-mails** : **Envoyer un test**, puis vérifiez la réception (et les indésirables).

Déjà réglés dans `render.yaml` : devise XOF, Côte d'Ivoire, livraison 2 000 F CFA (offerte dès 40 000 F CFA), région Francfort (la plus proche de l'Afrique de l'Ouest), base sur le disque `/var/data`. Pour les modifier : **Environment** dans le tableau de bord Render, puis **Save and deploy**.

> La devise ne peut plus changer une fois la base créée : la boutique refuse de démarrer plutôt que d'afficher des prix faux. Choisissez XOF (UEMOA) ou XAF (CEMAC) dès le départ.

---

## 5. Paiement Mobile Money avec CinetPay

1. Ouvrez un compte marchand sur [cinetpay.com](https://cinetpay.com) et faites valider votre entreprise.
2. Dans l'espace marchand, menu **Intégrations**, relevez l'**API key** et le **Site ID**.
3. Dans Render → **Environment** : renseignez `CINETPAY_API_KEY` et `CINETPAY_SITE_ID`, puis **Save and deploy**.
4. Rien d'autre à déclarer : la boutique transmet elle-même l'adresse de notification (par exemple `https://boutique-a1b2.onrender.com/webhooks/cinetpay`) à chaque paiement, et revérifie chaque notification auprès de CinetPay avant de valider une commande.

Tous les prix doivent être des **multiples de 5 F CFA** (exigence des opérateurs Mobile Money) ; l'administration refuse les autres montants. Les remboursements CinetPay se font depuis l'espace marchand CinetPay ; dans l'administration, utilisez ensuite **Rembourser → marquer comme remboursée**, ce qui envoie l'avis au client.

**Stripe (carte bancaire)** : Stripe n'ouvre de compte marchand que dans certains pays ([liste officielle](https://stripe.com/global)) ; la Côte d'Ivoire n'y figure pas en accès direct. CinetPay accepte aussi les cartes Visa et Mastercard. Si votre entreprise est dans un pays couvert par Stripe : créez un endpoint de webhook vers l'adresse de votre boutique suivie de `/webhooks/stripe` avec les événements `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed` et `checkout.session.expired`, puis renseignez `STRIPE_SECRET_KEY` et `STRIPE_WEBHOOK_SECRET`.

---

## 6. Faire une démonstration en ligne (mode test)

Pour montrer la boutique sans encaisser d'argent : `SANDBOX_ENABLED=true` dans Render, puis redéployez. Une bannière « MODE TEST » apparaît sur la page de paiement simulée (carte `4242 4242 4242 4242`, ou Mobile Money avec le code `123456`).

**Remettez `SANDBOX_ENABLED=false` avant d'accueillir de vrais clients** : en mode test, n'importe qui peut « payer » une commande sans argent.

---

## 7. Nom de domaine personnalisé

1. Render → votre service → **Settings → Custom Domains** → ajoutez par exemple `www.ma-boutique.ci`.
2. Chez votre registraire, créez l'enregistrement DNS indiqué par Render (CNAME vers l'adresse `….onrender.com` du service). Render fournit le certificat HTTPS automatiquement.
3. Ajoutez `BASE_URL=https://www.ma-boutique.ci` dans **Environment** : c'est l'adresse utilisée dans les e-mails et les retours de paiement.

---

## 8. Sauvegardes

- Render fait une copie automatique du disque toutes les 24 heures, gardée environ 7 jours ([documentation](https://render.com/docs/disks)). Une restauration remet tout le disque en arrière, et Render la déconseille pour une base de données, qui pourrait revenir dans un état incohérent.
- La commande `npm run sauvegarde` produit une copie **cohérente** de la base, même boutique ouverte. Les copies vont dans `sauvegardes/` à côté de la base, et les 14 dernières sont gardées. Sur Render : onglet **Shell**, puis `npm run sauvegarde`. Téléchargez régulièrement une copie hors de Render.

---

## 9. Variantes

Trois alternatives au parcours principal : un autre service d'e-mails, un autre hébergeur, ou votre propre serveur.

### E-mails avec Brevo (au lieu de Gmail)

Utile si l'hébergeur bloque le SMTP (offre gratuite Render, offre Hobby de Railway), ou pour envoyer depuis votre propre nom de domaine. L'envoi passe par l'API HTTPS de Brevo, que ces hébergeurs ne bloquent pas.

1. Créez un compte sur [brevo.com](https://www.brevo.com) : l'offre gratuite permet 300 e-mails par jour ([détails](https://www.brevo.com/features/email-api/)).
2. Validez votre adresse d'expédition (menu **Expéditeurs, domaines et IP dédiées**).
3. Créez une clé API (**SMTP & API → Clés API**).
4. Réglages : `BREVO_API_KEY=xkeysib-…`, `MAIL_FROM=` l'adresse validée, et **supprimez** `SMTP_HOST` (sinon Gmail reste prioritaire) ou forcez `MAIL_TRANSPORT=brevo`.

### Railway

Créez un service depuis le dépôt GitHub, ajoutez un **volume** monté sur `/data` et `DATABASE_PATH=/data/boutique.db`. L'adresse publique et le proxy sont détectés automatiquement. L'offre Hobby ne permet pas le SMTP : utilisez Brevo ([réseau sortant Railway](https://docs.railway.com/networking/outbound-networking)).

### Votre propre serveur (VPS) avec Docker

Il faut un serveur Linux avec Docker, et un nom de domaine qui pointe vers son adresse IP.

```bash
# sur le serveur, dans le dossier du projet
cp .env.example .env     # puis remplissez : DOMAIN=boutique.example.com, ADMIN_PASSWORD, SESSION_SECRET, e-mails, CinetPay
docker compose up -d --build
```

Caddy obtient le certificat HTTPS tout seul. La base est dans le volume Docker `boutique-data`. Pour une sauvegarde : `docker compose exec boutique npm run sauvegarde`.

---

## 10. Liste de contrôle avant d'ouvrir

- [ ] `npm run verifier` (ou le panneau E-mails) ne signale plus rien d'important.
- [ ] `ADMIN_PASSWORD` robuste et connu de vous seul.
- [ ] `SANDBOX_ENABLED=false`.
- [ ] E-mail de test reçu dans la boîte de réception, pas dans les indésirables.
- [ ] Produits de démonstration supprimés ou remplacés par vos produits (prix multiples de 5 F CFA).
- [ ] Une vraie commande de petit montant payée par Mobile Money : e-mail client reçu, alerte gérant reçue, commande « Payée » dans l'administration. Remboursez-la ensuite depuis CinetPay.
- [ ] Pages légales (conditions générales de vente, mentions légales, politique de confidentialité) ajoutées selon la réglementation de votre pays : elles ne sont pas fournies avec la boutique.
- [ ] Une première sauvegarde téléchargée.
