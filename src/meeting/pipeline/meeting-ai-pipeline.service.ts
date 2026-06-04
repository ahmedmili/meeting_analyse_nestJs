import { Injectable } from '@nestjs/common';
import { AiService } from '../../ai/ai.service';
import { retryAsync, resolveWhisperxSpeakerOpts } from './meeting-pipeline-helpers.util';
import { MeetingPipelineLogger } from './meeting-pipeline-logger.service';

@Injectable()
export class MeetingAiPipelineService {
  private static readonly AI_RETRIES = 1;
  private static readonly AI_LIGHT_RETRIES = 0;

  constructor(
    private readonly aiService: AiService,
    private readonly pipelineLogger: MeetingPipelineLogger,
  ) {}

  isAvailable(): boolean {
    return this.aiService.isAvailable();
  }

  async checkHealth(): Promise<boolean> {
    return this.aiService.checkHealth();
  }

  runWhisperx(
    meetingId: string,
    wavBuffer: Buffer,
    filename: string,
    language: string | undefined,
    expectedSpeakers: number | undefined,
  ) {
    const speakerOpts = resolveWhisperxSpeakerOpts(expectedSpeakers);
    return retryAsync(
      () => this.aiService.runWhisperxPipeline(wavBuffer, filename, language, speakerOpts),
      MeetingAiPipelineService.AI_RETRIES,
      (attempt, error) => {
        this.pipelineLogger.structured('warn', 'ai_retry', meetingId, {
          stage: 'whisperx_pipeline',
          attempt,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
  }

  runDiarize(
    meetingId: string,
    wavBuffer: Buffer,
    filename: string,
    expectedSpeakers: number | undefined,
    alreadyPreprocessed = false,
  ) {
    return retryAsync(
      () =>
        this.aiService.runDiarize(
          wavBuffer,
          filename,
          expectedSpeakers,
          alreadyPreprocessed,
        ),
      MeetingAiPipelineService.AI_RETRIES,
      (attempt, error) => {
        this.pipelineLogger.structured('warn', 'ai_retry', meetingId, {
          stage: 'diarize_mfcc',
          attempt,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
  }

  runSummarize(transcript: string, lang: string) {
    return this.aiService.runSummarize(transcript, lang);
  }

  runStructured(meetingId: string, transcript: string, lang: string) {
    return retryAsync(
      () => this.aiService.runStructured(transcript, lang),
      MeetingAiPipelineService.AI_LIGHT_RETRIES,
      (attempt, error) => {
        this.pipelineLogger.structured('warn', 'ai_retry', meetingId, {
          stage: 'structured',
          attempt,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
  }
}
