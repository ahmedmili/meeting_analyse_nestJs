# Backend NestJS (Meeting Recorder)

Backend minimal pour le frontend Angular : réception des enregistrements, paramètres et recherche utilisateurs.  
Vue d’ensemble du pipeline IA : [../docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md).

## Endpoints

| Méthode | Route | Description |
|--------|--------|-------------|
| POST | `/meeting` | Créer une réunion (multipart: `audio`, `title`, `meeting_date`, `user_id`, `category_id`, `summary_model`, `lang`, etc.). Le champ **`participants` n’est plus utilisé** : la liste enregistrée (BDD, résumé, PDF) est **dérivée automatiquement** de la diarisation (noms reconnus + libellés du type « Voix non identifiée (SPEAKER_x) »). Un ancien client peut encore envoyer `participants` : il est ignoré. |
| GET | `/meeting/progress/:id` | Flux SSE de progression du traitement d'une réunion |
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
- `FRONTEND_ORIGIN` : origine CORS du frontend (défaut http://localhost:4200)
- `STORAGE_DIR` : dossier de stockage des fichiers (défaut `storage`)
- `AI_SERVICE_URL` : URL du microservice Python (ex. `http://127.0.0.1:8000`). Si défini, les fichiers WAV envoyés en POST `/meeting` sont envoyés au service Python (POST `/vad`, même format multipart que Postman) ; la réponse inclut `vad_segments` en cas de succès, ou `ai_status: "vad_error"` et `vad_error` en cas d’échec (ex. service Python non démarré).

Pour suivre la progression en temps réel, le frontend peut ouvrir `GET /meeting/progress/:id` (SSE), puis envoyer `client_meeting_id=:id` dans le multipart de `POST /meeting`.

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

Dans le frontend Angular, définir `serverUrl` vers ce backend en dev :

- `environment.ts` : `serverUrl: 'http://localhost:3000'`
- Puis lancer le frontend : `cd audio-recorder/frontend && npm run start`
- Lancer le backend : `cd backend && npm run start:dev`
