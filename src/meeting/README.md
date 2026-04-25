# Module `meeting` (NestJS)

## Organisation par **feature** + **barrels** (`index.ts`)

| Dossier | Rôle |
|--------|------|
| **`meeting.module.ts`** (racine) | Enregistre `AiModule`, `PdfModule`, contrôleurs, providers. |
| **`pipeline/`** | `MeetingController` (GET/POST HTTP) + `MeetingIngestService` (ingestion audio → IA → Prisma) + `meeting-speaker-enrichment.util.ts` (enrichissement locuteurs, partagé avec reprocess) + utilitaires (`diarize-transcript-merge.util.ts`, `meeting-pipeline-helpers.util.ts`). |
| **`export/`** | Téléchargements PDF, TXT, MD, audio — `MeetingExportController`. |
| **`progress/`** | SSE + jeton de progression — `MeetingProgressController`, `MeetingProgressService`, `MeetingProgressTokenService` (+ spec). |
| **`list/`** | Liste paginée — `MeetingsController` (+ spec). |
| **`shared/utils/`** | Fonctions pures (accès propriétaire, stockage, ffmpeg, texte d’export, appariement locuteurs). |

## Barrels (ré-exports)

- **`shared/utils/index.ts`** — exporte chaque `*.util.ts`.
- **`shared/index.ts`** — `export *` depuis `utils/`.
- **`progress/index.ts`**, **`export/index.ts`**, **`list/index.ts`**, **`pipeline/index.ts`** — exportent les classes publiques du dossier.
- **`index.ts`** (racine `meeting/`) — agrège features + `shared` (import optionnel pour le reste du monorepo).

`meeting.module.ts` importe les contrôleurs et services via les barrels **`./progress`**, **`./export`**, **`./list`**, **`./pipeline`**.

Les composants **pipeline** et **export** importent les utilitaires via **`from '../shared'`** (barrel), sauf le service de progression importé depuis **`../progress/...`**.
