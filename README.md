# Backend NestJS (Meeting Recorder)

Backend minimal pour le frontend Angular : réception des enregistrements, paramètres et recherche utilisateurs.  
Vue d’ensemble du pipeline IA : [../docs/ARCHITECTURE.md](../docs/ARCHITECTURE.md).

## Endpoints

| Méthode | Route | Description |
|--------|--------|-------------|
| POST | `/meeting` | Créer une réunion (multipart: `audio`, `title`, `participants`, `meeting_date`, `user_id`, `category_id`, `summary_model`, `lang`) |
| GET | `/params/categories` | Liste des catégories |
| GET | `/params/models` | Liste des modèles de résumé |
| GET | `/users/search?query=&paginate=&limit=&page=` | Recherche utilisateurs (stub) |

Les fichiers audio sont enregistrés dans le dossier `storage/` (ou `STORAGE_DIR`).

## Installation

```bash
cd backend
npm install
```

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
