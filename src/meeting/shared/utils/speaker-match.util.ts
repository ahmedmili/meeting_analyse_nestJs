import type { SpeakerInfo } from '../../../ai/ai.service';
import { PrismaService } from '../../../prisma/prisma.service';

/** Même logique que Python `SPEAKER_MATCH_THRESHOLD` (cosinus, strictement > seuil). */
export function speakerMatchThreshold(): number {
  const t = parseFloat(process.env.SPEAKER_MATCH_THRESHOLD ?? '0.9');
  return Number.isFinite(t) ? t : 0.9;
}

function includeLegacyGlobalProfiles(): boolean {
  return (process.env.SPEAKER_MATCH_INCLUDE_LEGACY_GLOBAL ?? '').trim().toLowerCase() === 'true';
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
  profiles: { id: string; name: string; embeddings: unknown; userId?: string | null }[],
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

function clearUnsafeIdentity(info: SpeakerInfo): SpeakerInfo {
  return {
    ...info,
    name: null,
    profile_id: null,
    confidence: null,
    identity_mode: 'needs_review',
    profile_match_source: null,
  };
}

function ownerScopedProfileWhere(ownerUserId: string | null | undefined) {
  const owner = (ownerUserId ?? '').trim();
  if (owner) {
    return includeLegacyGlobalProfiles()
      ? { OR: [{ userId: owner }, { userId: null }] }
      : { userId: owner };
  }
  return includeLegacyGlobalProfiles() ? undefined : { userId: null };
}

/**
 * Complète les entrées sans `name` en les comparant aux profils `SpeakerProfile` (Nest / Prisma).
 * Utile si le service Python n’a pas `DATABASE_URL` alors que Nest oui, ou si `/diarize` sans speaker_info.
 */
export async function enrichSpeakerInfoFromPrisma(
  prisma: PrismaService,
  speakerInfo: Record<string, SpeakerInfo>,
  ownerUserId?: string | null,
  threshold = speakerMatchThreshold(),
): Promise<Record<string, SpeakerInfo>> {
  const entries = Object.entries(speakerInfo);
  if (entries.length === 0) return speakerInfo;

  const profiles = await prisma.speakerProfile.findMany({
    where: ownerScopedProfileWhere(ownerUserId),
  });
  if (profiles.length === 0) {
    // No profiles in scope: any entry that references a Nest profile_id is stale — clear it.
    // Name-only entries (Python-matched) are preserved as-is.
    return Object.fromEntries(
      entries.map(([spkId, info]) => [
        spkId,
        info.profile_id ? clearUnsafeIdentity(info) : info,
      ]),
    );
  }

  const out: Record<string, SpeakerInfo> = { ...speakerInfo };
  for (const [spkId, info] of entries) {
    if (info.profile_id) {
      // A Nest profile_id was set — validate it belongs to this user's scope.
      const allowedProfile = profiles.find((p) => p.id === info.profile_id);
      if (!allowedProfile) {
        // profile_id references a profile outside the allowed scope — clear it.
        out[spkId] = clearUnsafeIdentity(info);
        continue;
      }
      out[spkId] = {
        ...info,
        name: allowedProfile.name,
        profile_id: allowedProfile.id,
      };
      continue;
    }
    // No profile_id — a name-only entry (e.g. Python-matched) is kept as-is;
    // we only attempt embedding-based matching when no identity is set at all.
    if (info.name) continue;

    if (!Array.isArray(info.embedding) || info.embedding.length === 0) continue;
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
