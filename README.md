# Backend NestJS (Meeting Recorder)

Backend minimal pour le frontend Angular : réception des enregistrements, paramètres et recherche utilisateurs.  
Vue d’ensemble du pipeline IA : [../docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md).

## Endpoints

| Méthode | Route | Description |
|--------|--------|-------------|
| POST | `/meeting` | Créer une réunion (multipart: `audio`, `title`, `meeting_date`, `user_id`, `category_id`, `summary_model`, `lang`, etc.). Le champ **`participants` n’est plus utilisé** : la liste enregistrée (BDD, résumé, PDF) est **dérivée automatiquement** de la diarisation (noms reconnus + libellés du type « Voix non identifiée (SPEAKER_x) »). Un ancien client peut encore envoyer `participants` : il est ignoré. |
| GET | `/meeting/progress/:id/token` | Retourne un jeton signé (court) pour ouvrir le flux SSE — **requiert** `Authorization: Bearer` (session Clerk) si `CLERK_SECRET_KEY` est défini |
| GET | `/meeting/progress/:id` | Flux SSE — route `@Public` mais **requiert** le query `?t=` (jeton retourné par `/token`) lorsque le secret de flux est configuré |
| GET | `/meeting/:id/txt` | Export TXT de la réunion sauvegardée |
| GET | `/meeting/:id/md` | Export Markdown de la réunion sauvegardée |
| GET | `/meeting/:id` | Détail d’une réunion (transcript, résumé, structuré, etc.) — utilisé par la page Historique |
| POST | `/meeting/:id/reprocess` | Relance le pipeline IA depuis l’audio WAV stocké |
| POST | `/meeting/:id/chat` | JSON `{ message }` — assistant Q/R sur le contenu de la réunion (appelle Python `POST /meeting_chat` ; Ollama optionnel côté Python) |
| GET | `/meetings?page=1&limit=10` | Liste paginée des réunions sauvegardées (tri: plus récent d'abord) |
| GET | `/params/categories` | Liste des catégories |
| GET | `/params/models` | Liste des modèles de résumé |
| GET | `/users/search?query=&paginate=&limit=&page=` | Recherche utilisateurs (stub) |

Les fichiers audio sont enregistrés dans le dossier `storage/` (ou `STORAGE_DIR`).

## Installation

```bash
cd backend
npm install
```

## Tests

```bash
cd backend
npm test
```

Suite unitaire minimale (Jest) : `*.spec.ts` sous `src/` (ex. progression meeting, liste paginée).

## Démarrage

```bash
# Développement (watch)
npm run start:dev

# Production
npm run build
npm run start:prod
```

Par défaut le serveur écoute sur le port **3000**.

## Variables d'environnement

Copier `.env.example` en `.env` et ajuster si besoin :

- `PORT` : port du serveur (défaut 3000)
- `FRONTEND_ORIGIN` : origine CORS du frontend Angular (**doit** être l’URL exacte du navigateur, ex. `http://localhost:3000` si le SPA tourne sur le port 3000). Par défaut `http://localhost:4200`. Le backend autorise aussi explicitement `http://localhost:4200` et `http://localhost:3000` pour le développement local.
- `CLERK_SECRET_KEY` : si défini, les routes protégées exigent `Authorization: Bearer <jeton de session Clerk>` ; doit être **le même projet Clerk** que la clé publishable du frontend (`pk_…`).
- `STORAGE_DIR` : dossier de stockage des fichiers (défaut `storage`)
- `AI_SERVICE_URL` : URL du microservice Python (ex. `http://127.0.0.1:8000`). Si défini, les fichiers WAV envoyés en POST `/meeting` sont envoyés au service Python (POST `/vad`, même format multipart que Postman) ; la réponse inclut `vad_segments` en cas de succès, ou `ai_status: "vad_error"` et `vad_error` en cas d’échec (ex. service Python non démarré).
- `PROGRESS_STREAM_SECRET` : secret pour signer les jetons du flux SSE (`/meeting/progress/:id?t=...`). Si vide, le backend utilise `CLERK_SECRET_KEY` lorsque défini. Voir aussi `REQUIRE_PROGRESS_STREAM_TOKEN` dans `.env.example`.

### Progression (SSE) et erreurs 401

Le flux attendu côté SPA (comme le frontend du dépôt) est :

1. `GET /meeting/progress/:id/token` avec `Authorization: Bearer <session Clerk>` (ajouté par l’interceptor HTTP).
2. Puis `GET /meeting/progress/:id?t=<jeton>` : le navigateur n’envoie pas d’en-tête `Authorization` sur `EventSource`, d’où le jeton en query.

**Ne pas** coller ces URLs dans la barre d’adresse du navigateur pour « tester » : sans en-tête Bearer, `/token` renvoie **401** ; sans `?t=...`, le SSE renvoie **401** — c’est normal.

Pour vérifier que l’app est correcte : DevTools → **Network** : la requête `.../token` doit avoir le statut 200 et la réponse `{ "token": "..." }` ; le flux SSE doit appeler la même origine avec `?t=...`.

**Clerk** : le `CLERK_SECRET_KEY` du backend et le `pk_...` du frontend doivent être la même appli Clerk. Si la session n’est pas prête, le jeton Bearer est vide et `/token` renvoie 401.

**CORS** : l’API et le front ne peuvent pas partager le même port s’ils sont deux processus distincts. Réglez `environment.serverUrl` côté Angular sur l’URL **du backend** (hôte + port d’écoute de Nest, ex. `http://localhost:3000` si c’est le port du serveur Nest).

## Observabilité minimale

- `POST /meeting` émet des logs structurés JSON (une ligne par événement) avec `meeting_id`.
- La réponse inclut `processing_metrics.timings_ms` avec les durées (ms) des étapes:
  - `vad`
  - `transcribe_diarize`
  - `summarize_structured`
  - `db`
  - `total`

## Retry automatique (minimal)

- Sur `POST /meeting`, le backend effectue automatiquement **1 retry** sur les appels IA critiques:
  - `vad`
  - `transcribe`
  - `diarize`
  - `summarize`
  - `structured`

## Architecture n-tier (backend + microservice Python)

1. Démarrer l’**application Python** (`meeting/python_app/`) avec un venv :
   ```bash
   cd meeting/python_app
   python -m venv .venv
   .venv\Scripts\activate    # Windows
   pip install -r requirements.txt
   python run.py
   # ou : uvicorn api.main:app --host 127.0.0.1 --port 8000
   ```
   (Écoute par défaut sur http://127.0.0.1:8000.)
2. Définir `AI_SERVICE_URL=http://127.0.0.1:8000` dans le `.env` du backend.
3. Le backend envoie le WAV au service Python (POST `/vad`, puis POST `/transcribe` si VAD OK), construit un résumé (template) à partir du transcript, et renvoie dans la réponse de POST `/meeting` : `vad_segments`, `transcript`, `transcript_segments`, `detected_language`, `summary`. Le service Python doit être lancé **avant** d’envoyer une réunion depuis l’app.

## Utilisation avec le frontend

- `serverUrl` dans `environment.ts` du frontend doit pointer vers **cette** API (même hôte et port que `PORT` / `npm run start:dev`), pas vers l’URL de la page Angular (sauf reverse proxy explicite).
- Si le front tourne sur le port **3000** et l’API sur un autre port, mettez `serverUrl` sur l’URL de l’API (ex. `http://localhost:3001`) et `FRONTEND_ORIGIN=http://localhost:3000` sur le backend.
