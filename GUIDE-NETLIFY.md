# Guide d'installation : Agent Statisticien sur Netlify

Stockage Netlify Database · version 3.0 · 9 décembre 2026

## 1. Ce que vous allez installer

L'Agent Statisticien tourne entièrement chez Netlify, sans serveur à louer ni Docker :

- **Le site** : `public/index.html` (identique à la version serveur), servi par le réseau de Netlify.
- **L'API** : une fonction Netlify, `netlify/functions/api.mjs`, qui répond à toutes les adresses `/api/...`. Mêmes routes, mêmes rôles (lecteur, analyste, validateur, admin) et mêmes règles que le serveur FastAPI v2.1. Le site et l'application mobile n'ont rien à changer, sauf l'adresse de l'API côté mobile.
- **Le stockage** : Netlify Database (PostgreSQL géré par Netlify). Comptes, historique, analyses, décisions, notifications, journal d'audit chaîné et blocage des connexions y sont enregistrés. Le schéma est dans `netlify/database/migrations/` et Netlify l'applique à chaque déploiement.

**Pourquoi Netlify Database et non Netlify Blobs ?** Blobs est un stockage de fichiers et de valeurs où « le dernier écrit gagne » : il ne garantit pas les opérations simultanées. L'application a besoin de garanties : deux validateurs distincts pour une décision importante, une chaîne d'audit SHA-256 par organisation, aucun doublon d'envoi, blocage après 5 mauvais mots de passe. Une vraie base de données les assure. Blobs reste disponible pour des fichiers, mais n'est pas utilisé ici.

**Pourquoi du JavaScript ?** Netlify n'exécute pas le serveur Python. L'API a donc été réécrite en JavaScript (Node.js). Les calculs (taille d'échantillon, PAR30, test de Welch, description d'un CSV) donnent les mêmes résultats que la version Python.

## 2. Avant de commencer

- Un compte Netlify (netlify.com). Vérifiez dans la page « Billing, limits, and compliance » de la documentation Netlify Database que votre offre inclut la base de données.
- Un compte GitHub (GitLab ou Bitbucket conviennent aussi).
- Node.js 22.13 ou plus récent (nodejs.org). Vérification : `node -v`
- Git. Vérification : `git --version`
- La ligne de commande Netlify, version 26 ou plus : `npm install -g netlify-cli`, puis `netlify --version`
- Le dossier du projet : `agent-statisticien-netlify`

Sous Windows, utilisez « Git Bash » : les commandes `curl` de ce guide y fonctionnent telles quelles.

## 3. Installer les dépendances

Dans le dossier du projet :

```
cd agent-statisticien-netlify
npm install @netlify/database nodemailer
```

`@netlify/database` donne accès à la base. `nodemailer` sert aux e-mails facultatifs ; installez-le même si vous n'envoyez pas d'e-mails, sinon la construction du site échoue. Cette commande crée `package-lock.json` : gardez-le dans Git.

## 4. Vérifier le code sur votre ordinateur

```
npm test
```

Résultat attendu : `17 tests réussis`. Ces tests utilisent une base SQLite simulée : ils vérifient les routes, les droits, la double validation, la chaîne d'audit et les calculs. Ils ne remplacent pas l'essai avec une vraie base (étape 5).

## 5. Essayer en local avec Netlify Dev

1. Connectez-vous : `netlify login`
2. Copiez le fichier de réglages : `cp .env.example .env`. Ouvrez `.env` et remplacez `SECRET` par le résultat de `openssl rand -hex 32`.
3. Lancez : `netlify dev`. Netlify démarre le site, la fonction et une base PostgreSQL locale. Si les tables n'existent pas, lancez dans un autre terminal : `netlify database migrations apply`
4. Ouvrez l'adresse affichée (en général http://localhost:8888).
5. Créez l'administrateur local :

```
curl -X POST http://localhost:8888/api/auth/register-org \
  -H "Content-Type: application/json" \
  -d '{"org":"Test","email":"moi@exemple.org","password":"un-mot-de-passe-long"}'
```

6. Connectez-vous sur le site avec ces identifiants. Arrêt : Ctrl+C.

Les données locales sont séparées de la production : rien de ce que vous faites ici n'y apparaîtra.

## 6. Mettre le projet sur GitHub

```
git init
git add .
git commit -m "Agent Statisticien pour Netlify"
```

Créez un dépôt **privé** vide sur GitHub, puis :

```
git remote add origin https://github.com/VOTRE-COMPTE/agent-statisticien-netlify.git
git branch -M main
git push -u origin main
```

Vérifiez sur GitHub que le fichier `.env` n'a pas été envoyé (le fichier `.gitignore` l'exclut).

## 7. Créer le projet Netlify

**Attention : c'est le premier déploiement qui crée la base de données**, dans la région des fonctions (Ohio par défaut). Si l'emplacement des données compte pour vous (loi sur les données personnelles, rapidité pour vos utilisateurs), lisez d'abord l'étape 12.

1. Sur app.netlify.com : « Add new project », puis « Import an existing project », puis GitHub. Autorisez l'accès et choisissez le dépôt.
2. Laissez les réglages de construction vides : `netlify.toml` indique déjà le dossier publié (`public`) et celui des fonctions.
3. Cliquez sur « Deploy ». La construction dure une à deux minutes.

Les noms des menus de Netlify évoluent : si un libellé diffère, cherchez le plus proche.

## 8. Renseigner les variables d'environnement

Dans le projet : « Project configuration », puis « Environment variables », puis « Add a variable ».

- **SECRET** (obligatoire, cochez « secret » si proposé) : résultat de `openssl rand -hex 32`. Sans elle, la connexion et la création de compte répondent par une erreur. Si vous la changez plus tard, tout le monde devra se reconnecter.
- **ALLOW_SIGNUP** : `0`. Seule la première organisation peut s'inscrire ; l'administrateur crée ensuite les comptes.
- **GEMINI_API_KEY** (facultatif) : active l'agent à modèle de langage. Sans elle, un agent à règles répond (taille d'échantillon, PAR30, définitions). Ajoutez `GEMINI_MODEL` (défaut : `gemini-3.5-flash-lite`) si vous voulez un autre modèle.
- **LLM_BUDGET_MS** (facultatif) : temps maximal accordé au modèle, 25000 par défaut. Passé ce délai, l'agent à règles répond à sa place.
- **MIN_ROWS** : `30`. Nombre minimal de lignes pour un résultat jugé fiable.
- **SMTP_HOST, SMTP_PORT, SMTP_TLS, SMTP_USER, SMTP_PASS, SMTP_FROM, BASE_URL** (facultatifs) : notifications par e-mail. Les messages ne contiennent que la référence du dossier et son état, jamais le montant, le risque ni la note.

Après chaque modification : « Deploys », puis « Trigger deploy ». Les nouvelles valeurs ne sont prises en compte qu'au déploiement suivant.

## 9. Vérifier la base de données

1. Dans le projet : « Data & Storage », puis « Database ». La base doit exister, et la migration `20261209000000_init` doit apparaître comme appliquée.
2. Si aucune base n'apparaît : choisissez « Create a database manually », puis relancez un déploiement.

## 10. Vérifier le site et créer l'administrateur

1. Ouvrez `https://NOM-DU-SITE.netlify.app/api/health`. Réponse attendue : `{"status":"ok","version":"2.1-netlify"}`
2. Créez l'administrateur (une seule fois), depuis le téléphone avec `https://NOM-DU-SITE.netlify.app/installer.html`, ou avec cette commande :

```
curl -X POST https://NOM-DU-SITE.netlify.app/api/auth/register-org \
  -H "Content-Type: application/json" \
  -d '{"org":"Mon organisation","email":"moi@exemple.org","password":"un-mot-de-passe-long"}'
```

3. Ouvrez `https://NOM-DU-SITE.netlify.app`, connectez-vous, puis créez les comptes de votre équipe dans le panneau « Comptes ». Rôles : lecteur = historique ; analyste = agent et calculs ; validateur = valide les décisions ; admin = comptes, seuil, journal.
4. Dans le panneau d'administration, fixez le seuil de double validation (en FCFA ; vide = désactivé).

## 11. Domaine personnalisé et HTTPS

1. « Domains », puis « Add a domain », et suivez les instructions DNS affichées.
2. Netlify délivre le certificat HTTPS tout seul. HTTPS reste obligatoire en production.
3. Si vous utilisez les e-mails, mettez `BASE_URL` à la nouvelle adresse et relancez un déploiement.

## 12. Choisir la région des données

La base est créée dans la région des fonctions du projet, Ohio par défaut. Les régions proposées pour les fonctions incluent Dublin, Francfort, São Paulo et deux régions américaines. Si vous voulez une région européenne, ou si la loi l'exige, procédez ainsi avant l'étape 7 :

1. `netlify sites:create` crée un projet vide, sans déploiement.
2. Dans ses réglages, réglez la région des fonctions.
3. Ajoutez les variables de l'étape 8, puis reliez le dépôt GitHub et lancez le premier déploiement.

Je n'ai pas trouvé dans la documentation de procédure pour déplacer une base existante vers une autre région : si le premier déploiement a déjà eu lieu, demandez conseil au support Netlify avant d'y mettre de vraies données. Faites valider l'emplacement par un juriste si vous traitez des données personnelles.

## 13. Application mobile

1. Dans `agent-statisticien-mobile/App.js`, remplacez la ligne `const API = "http://10.0.2.2:8000";` par `const API = "https://NOM-DU-SITE.netlify.app";`
2. Essai : `npm install`, puis `npx expo start` et l'application Expo Go sur le téléphone.
3. Fichier Android installable : `npm i -g eas-cli`, `eas login`, `eas build -p android --profile preview`.
4. Publication sur Google Play : compte développeur payant requis.

## 14. Sauvegardes et archivage du journal d'audit

**Instantanés de la base.** Netlify Database propose des instantanés et une restauration : tableau de bord de la base, page « Backup and recovery », ou interface de programmation. Prenez-en un avant chaque mise à jour importante. Il vous faut l'identifiant du projet (« Project configuration », « General », « Project ID ») et un jeton personnel Netlify :

```
curl -X POST https://api.netlify.com/api/v1/sites/ID-DU-PROJET/database/snapshot \
  -H "Authorization: Bearer VOTRE-JETON" \
  -H "Content-Type: application/json" \
  -d '{"name":"avant-mise-a-jour"}'
```

La liste se lit avec `GET .../database/snapshots`, la restauration avec `POST .../database/snapshot/ID-INSTANTANE/restore`. Essayez une restauration sur une branche de test avant d'en avoir besoin.

**Journal d'audit.** Chaque organisation a sa chaîne SHA-256. `GET /api/audit/verify` détecte une ligne modifiée, supprimée, permutée ou la fin du journal tronquée. Pour l'archivage, exportez régulièrement et gardez la copie hors de Netlify, avec la tête de chaîne (`head`) :

```
curl "https://NOM-DU-SITE.netlify.app/api/audit/export?after=0&limit=1000" \
  -H "Authorization: Bearer JETON-ADMIN"
```

Le jeton admin s'obtient avec `POST /api/auth/login`. Quelqu'un qui pourrait modifier à la fois les lignes et la tête dans la base masquerait une altération : la copie externe règle ce risque.

## 15. Mettre à jour

- **Changer le code** : modifiez, puis `git add .`, `git commit`, `git push`. Netlify redéploie.
- **Changer le schéma de la base** : ajoutez un nouveau fichier dans `netlify/database/migrations/` (par exemple `20270115000000_ajout_colonne.sql`). Ne modifiez jamais un fichier déjà appliqué. Préférez les changements compatibles avec l'ancien code (ajouter une colonne plutôt que renommer). Chaque aperçu de déploiement (« Deploy Preview ») utilise une copie isolée de la base : testez-y la migration avant de fusionner.
- **Rappel** : `npm test` avant chaque envoi.

## 16. Reprendre les données de l'ancien serveur

Ce n'est pas inclus. Ce qui est compatible : les mots de passe (même format scrypt) et la signature des jetons. Ce qui ne l'est pas : la chaîne du journal d'audit. Elle recommence à zéro sur Netlify. Avant d'arrêter l'ancien serveur, archivez son journal avec `GET /api/audit/export`. Si vous avez de vraies données à reprendre (comptes, analyses, décisions), demandez-moi un script d'import dédié plutôt que de copier à la main.

## 17. Ce qui a été testé, et ce qui ne l'a pas été

**Testé** : 17 tests automatiques sur base SQLite simulée (routes, rôles, double validation, détection d'une altération du journal, blocage des connexions, idempotence des envois, agent à règles, agent à modèle simulé et repli) ; compatibilité des mots de passe et des jetons avec le code Python ; test de Welch comparé à scipy (écart inférieur à 1e-9).

**Non testé** : un vrai déploiement sur Netlify, la vraie base Netlify Database (verrous, opérations simultanées, migrations), l'envoi d'e-mails, l'API Gemini réelle, l'application mobile contre Netlify, la tenue en charge. Après installation, faites cette vérification :

1. `/api/health` répond.
2. L'administrateur est créé ; une deuxième inscription est refusée (403).
3. Créez un analyste et deux validateurs. Soumettez une décision supérieure au seuil, validez-la avec les deux validateurs : elle doit passer à « approuvée » seulement à la deuxième validation.
4. `GET /api/audit/verify` (connecté en admin) renvoie `"ok": true`.
5. Six mauvais mots de passe pour une même adresse donnent une erreur 429.

## 18. Différences avec la version serveur

- **Journaux** : plus de dossier `logs/`. Les erreurs sont dans « Logs » puis « Functions » du projet. Recherchez `AUDIT_FALLBACK` (ligne de secours si la base était indisponible : à rapprocher du journal une fois rétablie) et `MAIL_ERROR`.
- **E-mails** : envoyés pendant la requête, avec une attente maximale de 5 secondes. Un échec n'empêche jamais une décision.
- **Agent à modèle de langage** : si le modèle ne répond pas dans le délai, l'agent à règles répond (le champ `mode` de la réponse vaut alors `rules`).
- **Validation simultanée** : la ligne de la décision est verrouillée pendant la validation, pour que le décompte des approbations reste exact quand deux validateurs agissent en même temps.
- **Réglages devenus inutiles** : `WORKERS`, `DB_POOL_*`, `DATABASE_URL`, `DOMAIN`, `POSTGRES_PASSWORD`.
- **Dates** : enregistrées en heure universelle (UTC).
- **Taille des envois** : 6 Mo au plus par requête (import d'un CSV pour `describe-csv`).
- **Base en veille** : Netlify permet de mettre la base en veille après une période d'inactivité ; la première requête suivante peut alors être plus lente. Le réglage est dans le tableau de bord de la base.
- **Démo** : le script `seed_demo` n'est pas repris. Créez les comptes par le panneau d'administration.

## 19. Dépannage

- **La construction échoue avec « Cannot find module »** : `npm install @netlify/database nodemailer` n'a pas été fait, ou `package.json` et `package-lock.json` n'ont pas été envoyés dans Git.
- **`/api/health` répond 404** : la fonction `api` n'est pas déployée. Vérifiez « Functions » dans le projet et le journal de construction.
- **Erreur « SECRET non configuré »** : ajoutez `SECRET` (16 caractères au moins) à l'étape 8, puis relancez un déploiement.
- **Erreur « Erreur serveur » et journal contenant « relation ... does not exist »** : les migrations ne sont pas appliquées. Regardez l'étape 9, puis relancez un déploiement.
- **Erreur 429 à la connexion** : 5 échecs en 15 minutes bloquent l'adresse e-mail concernée ; attendez le délai indiqué.
- **Erreur 403 « Inscription fermée »** : normal après la première organisation, `ALLOW_SIGNUP` vaut `0`. L'administrateur crée les comptes.
- **Tout le monde est déconnecté** : `SECRET` a changé, ou un mot de passe a été modifié (les anciens jetons sont alors refusés).
- **Les e-mails ne partent pas** : cherchez `MAIL_ERROR` dans les journaux des fonctions ; vérifiez `SMTP_HOST`, `SMTP_PORT` et `SMTP_TLS`.

## 20. Avant de l'utiliser pour de vrai

Données personnelles : validation par un juriste (cahier des charges, section 9). Secteur financier : conseil spécialisé. Le journal d'audit et la double validation aident à la traçabilité ; ils ne remplacent pas vos obligations légales.
