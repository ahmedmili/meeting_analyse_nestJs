import type { DiarizeResponse } from '../../ai/ai.service';
import {
  mergeMfccEmbeddingsIntoWhisperxSpeakers,
  whisperxToDiarizationSegments,
} from './whisperx-pipeline-mapper.util';

describe('whisperx-pipeline-mapper', () => {
  describe('mergeMfccEmbeddingsIntoWhisperxSpeakers', () => {
    it('does not assign the same profile to multiple WhisperX speakers', () => {
      const whisperxSegments = [
        { start: 0, end: 5, speaker: 'SPEAKER_00', text: 'hello' },
        { start: 5, end: 10, speaker: 'SPEAKER_01', text: 'world' },
      ];
      const diarize = {
        ok: true,
        diarization_segments: [
          { start_s: 0, end_s: 10, speaker: 'SPEAKER_0' },
        ],
        speaker_info: {
          SPEAKER_0: {
            name: 'Alice',
            profile_id: 'profile-alice',
            confidence: 0.95,
            embedding: [1, 2, 3],
            identity_mode: 'auto_assign' as const,
            profile_match_source: 'python' as const,
            voice_embedding_pipeline: 'python_mfcc' as const,
          },
        },
      } satisfies DiarizeResponse;

      const merged = mergeMfccEmbeddingsIntoWhisperxSpeakers(whisperxSegments, diarize);
      const named = Object.values(merged).filter((s) => s.name);
      expect(named).toHaveLength(1);
      expect(merged.SPEAKER_00?.name).toBe('Alice');
      expect(merged.SPEAKER_01?.name).toBeNull();
      expect(merged.SPEAKER_01?.profile_id).toBeNull();
    });

    it('assigns distinct MFCC clusters to distinct WhisperX speakers', () => {
      const whisperxSegments = [
        { start: 0, end: 4, speaker: 'SPEAKER_00', text: 'a' },
        { start: 4, end: 8, speaker: 'SPEAKER_01', text: 'b' },
      ];
      const diarize = {
        ok: true,
        diarization_segments: [
          { start_s: 0, end_s: 4, speaker: 'SPEAKER_0' },
          { start_s: 4, end_s: 8, speaker: 'SPEAKER_1' },
        ],
        speaker_info: {
          SPEAKER_0: {
            name: 'Alice',
            profile_id: 'p-alice',
            confidence: 0.95,
            embedding: [1],
            identity_mode: 'auto_assign' as const,
            profile_match_source: 'python' as const,
            voice_embedding_pipeline: 'python_mfcc' as const,
          },
          SPEAKER_1: {
            name: 'Bob',
            profile_id: 'p-bob',
            confidence: 0.94,
            embedding: [2],
            identity_mode: 'auto_assign' as const,
            profile_match_source: 'python' as const,
            voice_embedding_pipeline: 'python_mfcc' as const,
          },
        },
      } satisfies DiarizeResponse;

      const merged = mergeMfccEmbeddingsIntoWhisperxSpeakers(whisperxSegments, diarize);
      expect(merged.SPEAKER_00?.name).toBe('Alice');
      expect(merged.SPEAKER_01?.name).toBe('Bob');
    });

    it('preserves unmapped MFCC clusters for later speaker review', () => {
      const whisperxSegments = [
        { start: 0, end: 4, speaker: 'SPEAKER_00', text: 'a' },
      ];
      const diarize = {
        ok: true,
        diarization_segments: [
          { start_s: 0, end_s: 4, speaker: 'SPEAKER_0' },
          { start_s: 4, end_s: 8, speaker: 'SPEAKER_1' },
        ],
        speaker_info: {
          SPEAKER_0: {
            name: 'Alice',
            profile_id: 'p-alice',
            confidence: 0.95,
            embedding: [1],
            identity_mode: 'auto_assign' as const,
            profile_match_source: 'python' as const,
            voice_embedding_pipeline: 'python_mfcc' as const,
          },
          SPEAKER_1: {
            name: 'Bob',
            profile_id: 'p-bob',
            confidence: 0.94,
            embedding: [2],
            identity_mode: 'auto_assign' as const,
            profile_match_source: 'python' as const,
            voice_embedding_pipeline: 'python_mfcc' as const,
          },
        },
      } satisfies DiarizeResponse;

      const merged = mergeMfccEmbeddingsIntoWhisperxSpeakers(whisperxSegments, diarize);
      expect(merged.SPEAKER_00?.name).toBe('Alice');
      expect(merged.SPEAKER_00?.mapped_mfcc_speaker).toBe('SPEAKER_0');
      expect(merged.SPEAKER_1?.name).toBeNull();
      expect(merged.SPEAKER_1?.profile_id).toBeNull();
      expect(merged.SPEAKER_1?.embedding).toEqual([2]);
      expect(merged.SPEAKER_1?.identity_mode).toBe('needs_review');
    });
  });

  describe('whisperxToDiarizationSegments', () => {
    it('merges consecutive segments with the same speaker', () => {
      const segs = whisperxToDiarizationSegments({
        ok: true,
        segments: [
          { start: 0, end: 1, speaker: 'SPEAKER_00', text: 'a' },
          { start: 1, end: 2, speaker: 'SPEAKER_00', text: 'b' },
          { start: 2, end: 3, speaker: 'SPEAKER_01', text: 'c' },
        ],
      });
      expect(segs).toEqual([
        { start_s: 0, end_s: 2, speaker: 'SPEAKER_00' },
        { start_s: 2, end_s: 3, speaker: 'SPEAKER_01' },
      ]);
    });
  });
});
