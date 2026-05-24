import type { SpeakerInfo, SpeakerVoiceEmbeddingPipeline } from '../../ai/ai.service';

/** Résumé : métadonnées + résumé structuré JSON. */
export function buildMeetingChatContextBlock(meeting: {
  title: string;
  meetingDate: string | null;
  participants: string | null;
  aiStatus: string | null;
  summary: unknown;
  structured: unknown;
}): string {
  const lines: string[] = [];
  lines.push(`Titre: ${meeting.title || 'Réunion'}`);
  if (meeting.meetingDate) lines.push(`Date: ${meeting.meetingDate}`);
  if (meeting.participants) lines.push(`Participants: ${meeting.participants}`);
  if (meeting.aiStatus) lines.push(`Statut IA: ${meeting.aiStatus}`);
  const s = meeting.summary as Record<string, unknown> | null;
  if (s && typeof s === 'object') {
    const ctx = typeof s.context === 'string' ? s.context : '';
    if (ctx) lines.push(`Résumé: ${ctx}`);
    const kp = s.key_points;
    if (Array.isArray(kp) && kp.length) lines.push(`Points clés: ${kp.map(String).join(' | ')}`);
  }
  const st = meeting.structured as Record<string, unknown> | null;
  if (st && typeof st === 'object') {
    const acts = st.actions;
    const decs = st.decisions;
    if (Array.isArray(acts) && acts.length) lines.push(`Actions: ${acts.map(String).join(' | ')}`);
    if (Array.isArray(decs) && decs.length) lines.push(`Décisions: ${decs.map(String).join(' | ')}`);
  }
  return lines.join('\n');
}

export function buildSummaryTemplate(
  title: string,
  meetingDate: string,
  participants: string,
  summaryBody: { context: string; key_points: string[] },
  summaryModel: string,
): { title: string; date: string; participants: string; model: string; context: string; key_points: string[] } {
  const dateLabel =
    meetingDate && !Number.isNaN(Number(meetingDate))
      ? new Date(Number(meetingDate)).toLocaleDateString('fr-FR', {
          day: '2-digit',
          month: '2-digit',
          year: 'numeric',
        })
      : meetingDate || '';
  return {
    title:       title || 'Réunion',
    date:        dateLabel,
    participants: participants || '',
    model:       summaryModel || 'default',
    context:     summaryBody.context    || '',
    key_points:  summaryBody.key_points || [],
  };
}

export function maxVadEndSeconds(vadSegments: { start_s: number; end_s: number }[] | undefined): number {
  if (!vadSegments || vadSegments.length === 0) return 0;
  return vadSegments.reduce((max, seg) => Math.max(max, seg.end_s || 0), 0);
}

export function elapsedMs(startMs: number): number {
  return Date.now() - startMs;
}

/** Liste « participants » pour la BDD / résumé : noms reconnus + libellés pour voix non identifiées. */
export function buildParticipantsFromDiarization(
  nameMap: Record<string, string>,
  unknownSpeakers: { speaker_id: string }[],
): string {
  const set = new Set<string>();
  for (const n of Object.values(nameMap)) {
    const t = n?.trim();
    if (t) set.add(t);
  }
  for (const u of unknownSpeakers) {
    const id = u.speaker_id?.trim();
    if (id) set.add(`Voix non identifiée (${id})`);
  }
  return [...set].join(', ');
}

/** Cosinus 0–1 → pourcentage affiché (une décimale), plafonné à 100. */
export function confidenceToPercent(confidence: number | null | undefined): number | null {
  if (confidence == null || typeof confidence !== 'number' || Number.isNaN(confidence)) return null;
  const pct = Math.round(confidence * 1000) / 10;
  return Math.min(100, Math.max(0, pct));
}

/** Niveau « voix » pour le client : ai = pyannote, classic_ml = MFCC + sklearn, fallback = repli. */
export function voiceTierFromPipeline(
  p: string | null | undefined,
): 'ai' | 'classic_ml' | 'fallback' | null {
  if (!p) return null;
  if (p === 'ai_pyannote') return 'ai';
  if (p === 'python_mfcc') return 'classic_ml';
  if (p === 'fallback_single') return 'fallback';
  return null;
}

export function firstVoicePipeline(info: Record<string, SpeakerInfo>): SpeakerVoiceEmbeddingPipeline | null {
  for (const v of Object.values(info)) {
    const p = v.voice_embedding_pipeline;
    if (p === 'ai_pyannote' || p === 'python_mfcc' || p === 'fallback_single') return p;
  }
  return null;
}

/** Profil nommé : Nest (Prisma) si enrichissement API, sinon Python (historique / défaut). */
export function namedProfileMatchLayer(info: SpeakerInfo): 'python' | 'nest' {
  return info.profile_match_source === 'nest' ? 'nest' : 'python';
}

export async function retryAsync<T>(
  fn: () => Promise<T>,
  retries: number,
  onRetry?: (attempt: number, error: unknown) => void,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (error: unknown) {
      lastError = error;
      if (attempt < retries) onRetry?.(attempt + 1, error);
    }
  }
  throw lastError;
}

const SUPPORTED_LANGS = ['fr', 'en', 'ar'] as const;

/** Undefined → WhisperX / Whisper auto-detect language from audio. */
export function resolveWhisperxLanguage(lang?: string | null): string | undefined {
  const s = (lang ?? '').trim().toLowerCase();
  if (!s || s === 'auto') return undefined;
  return (SUPPORTED_LANGS as readonly string[]).includes(s) ? s : undefined;
}

/** Langue pour POST /structured après détection WhisperX. */
export function resolveStructuredLanguage(
  detected?: string | null,
  requestLang?: string | null,
): string {
  const d = (detected ?? '').trim().toLowerCase();
  if ((SUPPORTED_LANGS as readonly string[]).includes(d)) return d;
  return resolveWhisperxLanguage(requestLang) ?? 'fr';
}

/** Langue stockée en BDD : détectée si possible, sinon hint explicite, sinon fr. */
export function resolvePersistedMeetingLang(
  requestLang?: string | null,
  detected?: string | null,
): string {
  return resolveStructuredLanguage(detected, requestLang);
}

/**
 * Speaker hint for WhisperX/pyannote.
 * Auto (undefined expectedSpeakers): no min/max → model estimates within its defaults.
 * Manual N: range 1..N (not min=max) so the model can find fewer voices if needed.
 */
export function resolveWhisperxSpeakerOpts(expectedSpeakers?: number): {
  minSpeakers?: number;
  maxSpeakers?: number;
} {
  if (!Number.isFinite(expectedSpeakers) || (expectedSpeakers as number) < 2) {
    return {};
  }
  const max = Math.min(8, Math.max(2, Math.round(expectedSpeakers as number)));
  return { minSpeakers: 1, maxSpeakers: max };
}
