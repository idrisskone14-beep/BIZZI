# Paiement en ligne Jèko : guide Zeyds

Jèko encaisse en ligne : Wave, Orange Money, MTN MoMo, Moov Money et Djamo. Le paiement manuel (numéro Mobile Money + preuve) reste disponible en secours.

## Parcours

1. Le client envoie son dossier comme avant : offre d'emploi, promotion d'événement, livraison ou commande Food. Le dossier est enregistré en base avec sa référence Zeyds (`BZ-EMP-…`, `BZ-EVT-…`, `BZ-LIV-…`).
2. L'app propose ensuite « Payer en ligne avec Jèko ». Le client choisit son opérateur, puis il est redirigé vers la page de paiement Jèko.
3. `/api/jeko-checkout` lit le **montant en base**, jamais celui du navigateur, puis crée la demande de paiement Jèko (`POST /partner_api/payment_requests`, type `redirect`).
4. Une fois le paiement fait, Jèko envoie un webhook signé à `/api/jeko-webhook`. Le client revient sur `index.html?jeko=succes&ref=…` et l'app vérifie le statut via `/api/jeko-status`. Ce statut interroge aussi Jèko, parce qu'un échec n'envoie aucun webhook.
5. Le paiement est enregistré comme **payé et vérifié Jèko**, mais le dossier n'est pas activé automatiquement : l'admin le valide dans la console, où le badge « Payé via Jèko » apparaît.

Les forfaits prestataires (`provider_subscription`) sont pris en charge côté serveur. En revanche, l'app actuelle n'a plus d'écran de paiement de forfait (le formulaire `#paymentForm` a été retiré de `index.html`) : il faudra brancher `ZeydsJeko.offer({ kind: "provider_subscription", … })` quand cet écran reviendra.

## Mise en service (une seule fois)

1. **Accès API Jèko** : dans le Dashboard Business (https://business.jeko.africa), Paramètres > API & Webhooks, créez une clé API. Notez la clé, son identifiant et l'identifiant du magasin (`storeId`). Jèko n'a pas de bac à sable : prévoyez un magasin dédié aux tests.
2. **Webhook** : dans le même onglet, ajoutez le webhook du magasin avec l'URL `https://www.bizzis-africa.com/api/jeko-webhook`. Copiez le **secret webhook**, qui ne s'affiche qu'une seule fois.
3. **Variables Vercel** (projet du site, environnement Production), puis redéployez :

   | Variable | Valeur |
   |---|---|
   | `JEKO_API_KEY` | clé API (`X-API-KEY`) |
   | `JEKO_API_KEY_ID` | identifiant de la clé (`X-API-KEY-ID`) |
   | `JEKO_STORE_ID` | identifiant du magasin (UUID) |
   | `JEKO_WEBHOOK_SECRET` | secret du webhook |
   | `APP_URL` | facultatif : `https://www.bizzis-africa.com` (sinon le domaine de la requête est utilisé) |

4. **Vérification** : `https://www.bizzis-africa.com/api/jeko-status` doit répondre `{"ok":true,"configured":true}`. Tant que la réponse est `false`, l'app ne propose pas Jèko : seul le paiement manuel s'affiche.
5. **Test réel** : faites un petit paiement (une livraison, par exemple), puis vérifiez dans Neon que `payment_transactions` contient une ligne `status = paid` et `method = jeko_<opérateur>` pour la référence.

Pour couper Jèko côté app sans toucher au serveur, passez `payments.jeko.enabled` à `false` dans `config.js`.

## Données (tables existantes, aucune migration)

- `payment_checkout_sessions` : une ligne par référence Zeyds. `payload.attempts` liste les demandes Jèko. Chaque tentative a sa propre référence `<ref>-J1`, `<ref>-J2`… parce que Jèko refuse deux demandes avec la même référence.
- `payment_transactions` : une ligne `status = paid` par dossier payé. Ce traitement est idempotent : un webhook rejoué ne crée rien de plus.
- `payment_webhook_events` : journal de tous les webhooks Jèko reçus (`provider_name = 'jeko'`).
- Dossier lui-même : `paid_at` est mis à jour. Pour `payments` et `event_promotions`, une note « Payé et vérifié via Jèko » est ajoutée à `admin_note`. Si le montant reçu est inférieur au montant attendu, la note commence par « ATTENTION ».

## Points de vigilance

- Après **15 échecs consécutifs**, Jèko désactive le webhook sans prévenir, et il faut alors le recréer dans le Dashboard. Surveillez les erreurs `jeko-webhook` dans les logs Vercel.
- Les plafonds Jèko (`monthly_collection_limit_exceeded`, `operating_balance_limit_exceeded`) bloquent la création du paiement : l'app invite alors le client à payer manuellement.
- Les livraisons en espèces ne passent jamais par Jèko.
- Tests hors ligne : `node --test scripts/jeko/jeko.test.mjs`.
