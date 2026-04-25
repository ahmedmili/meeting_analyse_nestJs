import type { SpeakerInfo } from '../../../ai/ai.service';
import { PrismaService } from '../../../prisma/prisma.service';

/** Même logique que Python `SPEAKER_MATCH_THRESHOLD` (cosinus, strictement > seuil). */
export function speakerMatchThreshold(): number {
  const t = parseFloat(process.env.SPEAKER_MATCH_THRESHOLD ?? '0.9');
  return Number.isFinite(t) ? t : 0.9;
}

function cosineSimilarity(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom === 0 ? 0 : dot / denom;
}

/** Normalise le JSON Prisma : une matrice `number[][]` ou un seul vecteur aplati par erreur. */
function embeddingsAsVectors(raw: unknown): number[][] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const first = raw[0];
  if (typeof first === 'number') {
    return [raw as number[]];
  }
  return (raw as unknown[]).filter((row): row is number[] => Array.isArray(row) && row.length > 0) as number[][];
}

function bestProfileForEmbedding(
  embedding: number[],
  profiles: { id: string; name: string; embeddings: unknown }[],
  threshold: number,
): { id: string; name: string; confidence: number } | null {
  let best: { id: string; name: string; confidence: number } | null = null;
  for (const p of profiles) {
    for (const vec of embeddingsAsVectors(p.embeddings)) {
      if (vec.length !== embedding.length) continue;
      const sim = cosineSimilarity(embedding, vec);
      if (sim > threshold && (!best || sim > best.confidence)) {
        best = { id: p.id, name: p.name, confidence: sim };
      }
    }
  }
  return best;
}

/**
 * Complète les entrées sans `name` en les comparant aux profils `SpeakerProfile` (Nest / Prisma).
 * Utile si le service Python n’a pas `DATABASE_URL` alors que Nest oui, ou si `/diarize` sans speaker_info.
 */
export async function enrichSpeakerInfoFromPrisma(
  prisma: PrismaService,
  speakerInfo: Record<string, SpeakerInfo>,
  threshold = speakerMatchThreshold(),
): Promise<Record<string, SpeakerInfo>> {
  const need = Object.entries(speakerInfo).filter(
    ([, v]) => !v.name && Array.isArray(v.embedding) && v.embedding.length > 0,
  );
  if (need.length === 0) return speakerInfo;

  const profiles = await prisma.speakerProfile.findMany();
  if (profiles.length === 0) return speakerInfo;

  const out: Record<string, SpeakerInfo> = { ...speakerInfo };
  for (const [spkId, info] of need) {
    const m = bestProfileForEmbedding(info.embedding, profiles, threshold);
    if (m) {
      out[spkId] = {
        ...info,
        name: m.name,
        profile_id: m.id,
        confidence: Math.round(m.confidence * 10000) / 10000,
        profile_match_source: 'nest',
      };
    }
  }
  return out;
}
