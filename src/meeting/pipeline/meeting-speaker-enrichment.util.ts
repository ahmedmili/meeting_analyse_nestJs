import type { SpeakerInfo, SpeakerVoiceEmbeddingPipeline } from '../../ai/ai.service';
import type { PrismaService } from '../../prisma/prisma.service';
import { enrichSpeakerInfoFromPrisma } from '../shared';
import {
  buildParticipantsFromDiarization,
  confidenceToPercent,
  firstVoicePipeline,
  namedProfileMatchLayer,
  voiceTierFromPipeline,
} from './meeting-pipeline-helpers.util';

/** Résultat de diarization Python, tel que renvoyé par `AiService.runDiarize` */
export type DiarizationResultLike = {
  ok?: boolean;
  speaker_info?: Record<string, SpeakerInfo> | null;
  diarization_segments?: unknown;
};

export type EnrichedSpeakersForPipeline = {
  nameMap: Record<string, string>;
  unknown_speakers: {
    speaker_id: string;
    embedding: number[];
    voice_embedding_pipeline: SpeakerVoiceEmbeddingPipeline | null;
    voice_tier: ReturnType<typeof voiceTierFromPipeline>;
    profile_match_source: null;
  }[];
  pending_speaker_matches: {
    speaker_id: string;
    suggested_name: string;
    profile_id: string | null;
    match_percent: number | null;
    embedding: number[];
    profile_match_source: 'python' | 'nest';
    voice_embedding_pipeline: SpeakerVoiceEmbeddingPipeline | null;
    voice_tier: ReturnType<typeof voiceTierFromPipeline>;
    identity_mode: 'auto_assign' | 'suggest' | 'needs_review';
  }[];
  participants: string;
  speaker_matching: {
    voice_embedding_pipeline: ReturnType<typeof firstVoicePipeline>;
    voice_tier: ReturnType<typeof voiceTierFromPipeline>;
  } | null;
};

function toIdentityMode(confidence: number | null | undefined): 'auto_assign' | 'suggest' | 'needs_review' {
  if (typeof confidence !== 'number' || Number.isNaN(confidence)) return 'needs_review';
  if (confidence >= 0.93) return 'auto_assign';
  if (confidence >= 0.75) return 'suggest';
  return 'needs_review';
}

/**
 * Même logique que l’ingestion: enrichissement Prisma, cartes noms, participants, correspondances.
 * Utilisé par `POST /meeting` (ingest) et `POST /meeting/:id/reprocess`.
 */
export async function enrichSpeakersAfterDiarization(
  prisma: PrismaService,
  diarize: DiarizationResultLike | null | undefined,
  ownerUserId?: string | null,
): Promise<EnrichedSpeakersForPipeline> {
  const d = diarize ?? {};
  let speakerInfo: Record<string, SpeakerInfo> = d.ok
    ? { ...(d.speaker_info as Record<string, SpeakerInfo> | undefined) }
    : {};
  if (d.ok && Object.keys(speakerInfo).length > 0) {
    speakerInfo = await enrichSpeakerInfoFromPrisma(prisma, speakerInfo, ownerUserId);
  }

  let speakerMatching: EnrichedSpeakersForPipeline['speaker_matching'] = null;
  if (d.ok && Object.keys(speakerInfo).length > 0) {
    const vp = firstVoicePipeline(speakerInfo);
    speakerMatching = {
      voice_embedding_pipeline: vp,
      voice_tier: voiceTierFromPipeline(vp),
    };
  }

  const nameMap: Record<string, string> = {};
  const unknownSpeakers: EnrichedSpeakersForPipeline['unknown_speakers'] = [];
  const pendingSpeakerMatches: EnrichedSpeakersForPipeline['pending_speaker_matches'] = [];
  for (const [spkId, info] of Object.entries(speakerInfo)) {
    const vPipe = info.voice_embedding_pipeline ?? null;
    const vTier = voiceTierFromPipeline(vPipe);
    if (info.identity_mode === 'user_confirmed') continue;
    const identityMode =
      info.identity_mode === 'auto_assign' ||
      info.identity_mode === 'suggest' ||
      info.identity_mode === 'needs_review'
        ? info.identity_mode
        : toIdentityMode(info.confidence);
    if (info.name) {
      // Only high-confidence matches rename speakers in the transcript; suggestions stay as SPEAKER_xx.
      if (identityMode === 'auto_assign') {
        nameMap[spkId] = info.name;
      }
      pendingSpeakerMatches.push({
        speaker_id: spkId,
        suggested_name: info.name,
        profile_id: info.profile_id ?? null,
        match_percent: confidenceToPercent(info.confidence),
        embedding: Array.isArray(info.embedding) ? info.embedding : [],
        profile_match_source: namedProfileMatchLayer(info),
        voice_embedding_pipeline: vPipe,
        voice_tier: vTier,
        identity_mode: identityMode,
      });
    } else {
      unknownSpeakers.push({
        speaker_id: spkId,
        embedding: info.embedding ?? [],
        voice_embedding_pipeline: vPipe,
        voice_tier: vTier,
        profile_match_source: null,
      });
    }
  }
  return {
    nameMap,
    unknown_speakers: unknownSpeakers,
    pending_speaker_matches: pendingSpeakerMatches,
    participants: buildParticipantsFromDiarization(nameMap, unknownSpeakers),
    speaker_matching: speakerMatching,
  };
}

/** Lists for GET /meeting/:id from stored `speakerInfo` (no Prisma round-trip). */
export function buildSpeakerListsFromSpeakerInfo(
  speakerInfo: Record<string, SpeakerInfo> | null | undefined,
): Pick<EnrichedSpeakersForPipeline, 'unknown_speakers' | 'pending_speaker_matches'> {
  const info = speakerInfo && typeof speakerInfo === 'object' ? speakerInfo : {};
  const unknown_speakers: EnrichedSpeakersForPipeline['unknown_speakers'] = [];
  const pending_speaker_matches: EnrichedSpeakersForPipeline['pending_speaker_matches'] = [];
  for (const [spkId, spk] of Object.entries(info)) {
    const vPipe = spk.voice_embedding_pipeline ?? null;
    const vTier = voiceTierFromPipeline(vPipe);
    // Skip speakers already confirmed by the user — no action needed.
    if (spk.identity_mode === 'user_confirmed') continue;
    if (spk.name) {
      pending_speaker_matches.push({
        speaker_id: spkId,
        suggested_name: spk.name,
        profile_id: spk.profile_id ?? null,
        match_percent: confidenceToPercent(spk.confidence),
        embedding: Array.isArray(spk.embedding) ? spk.embedding : [],
        profile_match_source: namedProfileMatchLayer(spk),
        voice_embedding_pipeline: vPipe,
        voice_tier: vTier,
        identity_mode: toIdentityMode(spk.confidence),
      });
    } else if (Array.isArray(spk.embedding) && spk.embedding.length > 0) {
      unknown_speakers.push({
        speaker_id: spkId,
        embedding: spk.embedding,
        voice_embedding_pipeline: vPipe,
        voice_tier: vTier,
        profile_match_source: null,
      });
    }
  }
  return { unknown_speakers, pending_speaker_matches };
}
