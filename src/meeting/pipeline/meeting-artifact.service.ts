import { Injectable } from '@nestjs/common';
import { resolve } from 'path';
import { AiService } from '../../ai/ai.service';
import { MEETING_STORAGE_DIR } from '../shared';
import { retryAsync } from './meeting-pipeline-helpers.util';
import { MeetingPipelineLogger } from './meeting-pipeline-logger.service';

@Injectable()
export class MeetingArtifactService {
  private static readonly AI_RETRIES = 1;

  constructor(
    private readonly aiService: AiService,
    private readonly pipelineLogger: MeetingPipelineLogger,
  ) {}

  async exportAudioArtifactsPhase1(
    meetingId: string,
    wavBuffer: Buffer,
    fullWavBasename: string,
    diarize: {
      ok?: boolean;
      diarization_segments?: unknown;
    } | null,
  ): Promise<{ manifest: object | undefined }> {
    if (
      !diarize?.ok ||
      !Array.isArray(diarize.diarization_segments) ||
      diarize.diarization_segments.length === 0
    ) {
      return { manifest: undefined };
    }

    const segments = diarize.diarization_segments;

    const art = await retryAsync(
      () =>
        this.aiService.runExportAudioArtifacts({
          wavBuffer,
          filename: fullWavBasename,
          meetingId,
          storageDirAbs: resolve(MEETING_STORAGE_DIR),
          fullWavBasename,
          diarizationSegments: segments,
          runPhase1: true,
        }),
      MeetingArtifactService.AI_RETRIES,
      (attempt, error) => {
        this.pipelineLogger.structured('warn', 'ai_retry', meetingId, {
          stage: 'audio_artifacts_phase1',
          attempt,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );

    if (art?.ok && art.manifest) {
      return { manifest: art.manifest as object };
    }
    if (art && !art.ok) {
      this.pipelineLogger.structured('warn', 'audio_artifacts_phase1_failed', meetingId, {
        error: art.error ?? 'unknown',
      });
    }
    return { manifest: undefined };
  }
}
