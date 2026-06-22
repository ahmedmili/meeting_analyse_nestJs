import type {
  DiarizeResponse,
  SpeakerInfo,
  WhisperxPipelineResponse,
  WhisperxPipelineSegment,
} from '../../ai/ai.service';
import type { DiarizationResultLike } from './meeting-speaker-enrichment.util';

/**
 * Convertit les segments mot-par-mot/run-par-run du pipeline WhisperX en segments
 * de diarization compatibles avec `runExportAudioArtifacts` et
 * `enrichSpeakersAfterDiarization` (`{ start_s, end_s, speaker }`).
 * Les segments consécutifs portant le même speaker sont fusionnés.
 */
export function whisperxToDiarizationSegments(
  resp: WhisperxPipelineResponse | null | undefined,
): { start_s: number; end_s: number; speaker: string }[] {
  const segs = Array.isArray(resp?.segments) ? resp!.segments! : [];
  if (segs.length === 0) return [];
  const out: { start_s: number; end_s: number; speaker: string }[] = [];
  for (const seg of segs) {
    const speaker = String(seg.speaker ?? '').trim() || 'UNKNOWN';
    const start_s = Number(seg.start ?? 0);
    const end_s = Number(seg.end ?? 0);
    if (!Number.isFinite(start_s) || !Number.isFinite(end_s) || end_s <= start_s) continue;
    const prev = out[out.length - 1];
    if (prev && prev.speaker === speaker && start_s - prev.end_s <= 0.001) {
      prev.end_s = Math.max(prev.end_s, end_s);
    } else {
      out.push({
        start_s: Number(start_s.toFixed(2)),
        end_s: Number(end_s.toFixed(2)),
        speaker,
      });
    }
  }
  return out;
}

function overlapDuration(a: { start: number; end: number }, b: { start: number; end: number }): number {
  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
}

/**
 * Pour chaque speaker WhisperX, trouve le speaker MFCC (issu de `/api/diarize`)
 * dont les segments chevauchent le plus en temps, puis copie son embedding et
 * métadonnées profils (`name`, `profile_id`, `confidence`, etc.) dans le
 * `speaker_info` indexé sur les labels WhisperX.
 *
 * Si aucun overlap, l'entrée garde `embedding: []` et la pipeline source vaut
 * `ai_whisperx_pipeline` (pas de matching possible côté Prisma).
 */
function emptyWhisperxSpeakerInfo(): SpeakerInfo {
  return {
    name: null,
    profile_id: null,
    confidence: null,
    embedding: [],
    identity_mode: 'needs_review',
    profile_match_source: null,
    voice_embedding_pipeline: 'ai_whisperx_pipeline',
  };
}

function speakerInfoFromMfcc(
  mfccSpeaker: string,
  mfccInfo: SpeakerInfo,
  overlapS: number | null,
): SpeakerInfo {
  return {
    name: mfccInfo.name ?? null,
    profile_id: mfccInfo.profile_id ?? null,
    confidence: mfccInfo.confidence ?? null,
    embedding: Array.isArray(mfccInfo.embedding) ? mfccInfo.embedding : [],
    identity_mode: mfccInfo.identity_mode ?? null,
    profile_match_source: mfccInfo.profile_match_source ?? null,
    voice_embedding_pipeline: mfccInfo.voice_embedding_pipeline ?? 'python_mfcc',
    mapped_mfcc_speaker: mfccSpeaker,
    mapping_overlap_s: overlapS,
  };
}

function mfccOverlapByWhisperxSpeaker(
  wxSpk: string,
  segs: WhisperxPipelineSegment[],
  mfccSegments: { start_s?: number; end_s?: number; speaker?: string }[],
): Record<string, number> {
  const wxIntervals = segs
    .filter((s) => String(s.speaker ?? '').trim() === wxSpk)
    .map((s) => ({ start: Number(s.start ?? 0), end: Number(s.end ?? 0) }))
    .filter((iv) => Number.isFinite(iv.start) && Number.isFinite(iv.end) && iv.end > iv.start);

  const overlapByMfcc: Record<string, number> = {};
  for (const wxIv of wxIntervals) {
    for (const mfcc of mfccSegments) {
      const mfccSpk = String(mfcc.speaker ?? '').trim();
      if (!mfccSpk) continue;
      const mfccIv = { start: Number(mfcc.start_s ?? 0), end: Number(mfcc.end_s ?? 0) };
      if (!Number.isFinite(mfccIv.start) || !Number.isFinite(mfccIv.end) || mfccIv.end <= mfccIv.start) continue;
      const o = overlapDuration(wxIv, mfccIv);
      if (o > 0) {
        overlapByMfcc[mfccSpk] = (overlapByMfcc[mfccSpk] ?? 0) + o;
      }
    }
  }
  return overlapByMfcc;
}

/**
 * Assign each MFCC cluster and stored profile at most once. When WhisperX finds more
 * speakers than MFCC clusters, extra speakers stay unknown instead of inheriting
 * the same profile as the best-overlap match.
 */
export function mergeMfccEmbeddingsIntoWhisperxSpeakers(
  whisperxSegments: WhisperxPipelineSegment[] | null | undefined,
  diarize: DiarizeResponse | null | undefined,
): Record<string, SpeakerInfo> {
  const segs = Array.isArray(whisperxSegments) ? whisperxSegments : [];
  const whisperxSpeakers = Array.from(
    new Set(segs.map((s) => String(s.speaker ?? '').trim()).filter((s) => s.length > 0)),
  );
  const mfccSegments = Array.isArray(diarize?.diarization_segments)
    ? diarize!.diarization_segments!
    : [];
  const mfccSpeakerInfo: Record<string, SpeakerInfo> =
    (diarize?.speaker_info as Record<string, SpeakerInfo> | undefined) ?? {};

  type WxCandidate = { wxSpk: string; bestMfcc: string | null; bestOverlap: number };
  const candidates: WxCandidate[] = whisperxSpeakers.map((wxSpk) => {
    const overlapByMfcc = mfccOverlapByWhisperxSpeaker(wxSpk, segs, mfccSegments);
    let bestMfcc: string | null = null;
    let bestOverlap = 0;
    for (const [k, v] of Object.entries(overlapByMfcc)) {
      if (v > bestOverlap) {
        bestOverlap = v;
        bestMfcc = k;
      }
    }
    return { wxSpk, bestMfcc, bestOverlap };
  });
  candidates.sort((a, b) => b.bestOverlap - a.bestOverlap);

  const usedMfccClusters = new Set<string>();
  const usedProfileIds = new Set<string>();
  const out: Record<string, SpeakerInfo> = {};

  for (const { wxSpk, bestMfcc, bestOverlap } of candidates) {
    if (!bestMfcc || bestOverlap <= 0 || !mfccSpeakerInfo[bestMfcc]) {
      out[wxSpk] = emptyWhisperxSpeakerInfo();
      continue;
    }
    if (usedMfccClusters.has(bestMfcc)) {
      out[wxSpk] = emptyWhisperxSpeakerInfo();
      continue;
    }
    usedMfccClusters.add(bestMfcc);

    const mfccInfo = mfccSpeakerInfo[bestMfcc];
    const profileId = mfccInfo.profile_id ?? null;
    if (profileId && usedProfileIds.has(profileId)) {
      out[wxSpk] = {
        ...emptyWhisperxSpeakerInfo(),
        embedding: Array.isArray(mfccInfo.embedding) ? mfccInfo.embedding : [],
        voice_embedding_pipeline: mfccInfo.voice_embedding_pipeline ?? 'python_mfcc',
      };
      continue;
    }
    if (profileId) {
      usedProfileIds.add(profileId);
    }

    out[wxSpk] = speakerInfoFromMfcc(
      bestMfcc,
      { ...mfccInfo, profile_id: profileId },
      Number(bestOverlap.toFixed(2)),
    );
  }

  for (const [mfccSpk, mfccInfo] of Object.entries(mfccSpeakerInfo)) {
    if (usedMfccClusters.has(mfccSpk)) continue;
    if (!Array.isArray(mfccInfo.embedding) || mfccInfo.embedding.length === 0) continue;
    if (out[mfccSpk]) continue;
    out[mfccSpk] = {
      ...speakerInfoFromMfcc(mfccSpk, mfccInfo, null),
      name: null,
      profile_id: null,
      confidence: null,
      identity_mode: 'needs_review',
      profile_match_source: null,
    };
  }
  return out;
}

/**
 * Construit la vue compatible `enrichSpeakersAfterDiarization` à partir de la
 * réponse WhisperX et du `speaker_info` enrichi par MFCC.
 */
export function whisperxToDiarizationResultLike(
  resp: WhisperxPipelineResponse | null | undefined,
  enrichedSpeakerInfo: Record<string, SpeakerInfo>,
): DiarizationResultLike {
  if (!resp?.ok) {
    return {
      ok: false,
      speaker_info: {},
      diarization_segments: [],
    };
  }
  return {
    ok: true,
    diarization_segments: whisperxToDiarizationSegments(resp),
    speaker_info: enrichedSpeakerInfo,
  };
}

/**
 * Construit `transcript` (texte complet sanitisé) et `diarized_transcript`
 * (lignes par speaker) à partir des `segments` du pipeline WhisperX.
 * Forme identique à l'ancien `buildTranscriptAndDiarizedFromPipelineTurns`
 * pour ne pas casser le contrat consommé par le frontend.
 */
export function buildTranscriptAndDiarizedFromWhisperx(
  resp: WhisperxPipelineResponse | undefined,
  sanitize: (s: string) => string,
  nameMap: Record<string, string>,
  identityBySpeaker: Record<
    string,
    { identity_confidence: number | null; identity_mode: 'auto_assign' | 'suggest' | 'needs_review' }
  >,
): { transcriptText: string; diarizedRows: unknown[] } {
  const segs = Array.isArray(resp?.segments) ? resp!.segments! : [];
  const diarizedRows = segs.map((seg) => {
    const spk = String(seg.speaker ?? '?').trim() || '?';
    const rawText = sanitize(String(seg.text ?? ''));
    return {
      start: Number(seg.start ?? 0),
      end: Number(seg.end ?? 0),
      text: rawText,
      speaker: nameMap[spk] ?? spk,
      speaker_id: spk,
      is_overlap: false,
      speaker_conflict: false,
      speaker_confidence: 1,
      speaker_assignment: 'default' as const,
      identity_confidence: identityBySpeaker[spk]?.identity_confidence ?? null,
      identity_mode: identityBySpeaker[spk]?.identity_mode ?? ('needs_review' as const),
    };
  });
  const transcriptText = sanitize(
    diarizedRows
      .map((r) => String(r.text ?? '').trim())
      .filter((t) => t.length > 0)
      .join(' ')
      .trim(),
  );
  return { transcriptText, diarizedRows };
}
