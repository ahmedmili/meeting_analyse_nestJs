import type { SpeakerInfo, SpeakerVoiceEmbeddingPipeline, SummarizeResponse } from '../../ai/ai.service';

const SUMMARY_STUB_MARKERS = [
  'disabled_temporarily',
  'Synthèse IA temporairement désactivée',
  'Synthèse IA indisponible',
];

/** True si le résumé stocké est l’ancien stub ou un repli d’échec minimal. */
export function isStubOrFallbackSummary(summary: unknown): boolean {
  const s = summary as Record<string, unknown> | null;
  if (!s || typeof s !== 'object') return true;
  const model = String(s.model ?? '').toLowerCase();
  if (model === 'disabled_temporarily' || model.endsWith('_fallback')) return true;
  const kp = s.key_points;
  if (Array.isArray(kp) && kp.some((p) => SUMMARY_STUB_MARKERS.some((m) => String(p).includes(m)))) {
    return true;
  }
  return false;
}

/** Corps résumé pour l’ingest : Python /summarize ou repli transcript (TF-IDF-style). */
export function resolveIngestSummaryBody(
  transcript: string,
  summarize: SummarizeResponse | null | undefined,
): { context: string; key_points: string[]; modelUsed: string } {
  if (summarize?.ok) {
    const ctx = (summarize.context ?? '').trim();
    const keyPoints = (summarize.key_points ?? []).map(String).filter((p) => p.trim());
    if (ctx || keyPoints.length) {
      return {
        context: ctx,
        key_points: keyPoints.length ? keyPoints : [ctx.slice(0, 500)],
        modelUsed: summarize.model_used?.trim() || 'default',
      };
    }
  }
  const err = summarize?.error?.trim();
  const excerpt = transcript.slice(0, 2000) + (transcript.length > 2000 ? '…' : '');
  return {
    context: excerpt,
    key_points: [
      err
        ? `Synthèse IA indisponible (${err}). Aperçu brut du transcript ci-dessus.`
        : 'Synthèse IA indisponible. Aperçu brut du transcript ci-dessus.',
    ],
    modelUsed: 'tfidf_fallback',
  };
}

/** Derniers tours de chat envoyés au service Python (max 6 tours, ~4k caractères). */
export function capMeetingChatHistory(
  history: { role: 'user' | 'assistant'; content: string }[] | undefined,
): { role: 'user' | 'assistant'; content: string }[] {
  const items = (history ?? [])
    .filter((h) => h?.content?.trim() && (h.role === 'user' || h.role === 'assistant'))
    .slice(-6);
  let chars = 0;
  const out: { role: 'user' | 'assistant'; content: string }[] = [];
  for (let i = items.length - 1; i >= 0; i--) {
    const content = items[i].content.trim();
    if (chars + content.length > 4000) break;
    chars += content.length;
    out.unshift({ role: items[i].role, content });
  }
  return out;
}

/** Extrait transcript pour le chat : tête + queue pour les longues réunions. */
export function buildTranscriptExcerptForChat(
  transcript: string,
  opts?: { headChars?: number; tailChars?: number },
): string {
  const raw = (transcript ?? '').trim();
  if (!raw) return '';
  const head = opts?.headChars ?? 9000;
  const tail = opts?.tailChars ?? 9000;
  if (raw.length <= head + tail) return raw;
  const tailText = raw.slice(-tail);
  return `${raw.slice(0, head)}\n\n[… section centrale omise …]\n\n${tailText}`;
}

/** Résumé : métadonnées + résumé structuré JSON. */
export function buildMeetingChatContextBlock(meeting: {
  title: string;
  meetingDate: string | null;
  participants: string | null;
  aiStatus: string | null;
  detectedLanguage?: string | null;
  summary: unknown;
  structured: unknown;
  diarizedTranscript?: unknown;
}): string {
  const lines: string[] = [];
  lines.push(`Titre: ${meeting.title || 'Réunion'}`);
  if (meeting.meetingDate) lines.push(`Date: ${meeting.meetingDate}`);
  if (meeting.participants) lines.push(`Participants: ${meeting.participants}`);
  if (meeting.aiStatus) lines.push(`Statut IA: ${meeting.aiStatus}`);
  const detected = (meeting.detectedLanguage ?? '').trim();
  if (detected) lines.push(`Langue détectée: ${detected}`);
  const s = meeting.summary as Record<string, unknown> | null;
  if (s && typeof s === 'object') {
    const ctx = typeof s.context === 'string' ? s.context : '';
    if (ctx) lines.push(`Résumé: ${ctx}`);
    const kp = s.key_points;
    if (Array.isArray(kp) && kp.length) lines.push(`Points clés (résumé): ${kp.map(String).join(' | ')}`);
  }
  const st = meeting.structured as Record<string, unknown> | null;
  if (st && typeof st === 'object') {
    const stKp = st.key_points;
    if (Array.isArray(stKp) && stKp.length) {
      lines.push(`Points clés (structuré): ${stKp.map(String).join(' | ')}`);
    }
    const acts = st.actions;
    const decs = st.decisions;
    if (Array.isArray(acts) && acts.length) lines.push(`Actions: ${acts.map(String).join(' | ')}`);
    if (Array.isArray(decs) && decs.length) lines.push(`Décisions: ${decs.map(String).join(' | ')}`);
  }
  const diarized = meeting.diarizedTranscript;
  if (Array.isArray(diarized) && diarized.length > 0) {
    const turns = diarized.slice(0, 12) as { speaker?: string; text?: string }[];
    const excerpt = turns
      .map((t) => `${t.speaker ?? '?'}: ${String(t.text ?? '').trim()}`)
      .filter((l) => l.length > 2)
      .join('\n');
    if (excerpt) lines.push(`Extrait dialogue:\n${excerpt}`);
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
