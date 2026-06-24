import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { elapsedMs, resolvePersistedMeetingLang } from './meeting-pipeline-helpers.util';

export type MeetingStageEvent = {
  stage: string;
  started_at_ms: number;
  ended_at_ms?: number;
  ok?: boolean;
  error?: string;
};

export type PersistIngestParams = {
  meetingId: string;
  filename: string;
  meetingDate: string;
  effectiveUserId: string;
  categoryId: string;
  effectiveSummaryModel: string;
  lang: string;
  body: Record<string, unknown>;
  timingsMs: Record<string, number>;
  stageEvents: MeetingStageEvent[];
  requestStartMs: number;
  storedAudioArtifacts?: object;
};

@Injectable()
export class MeetingPersistenceService {
  constructor(private readonly prisma: PrismaService) {}

  async markMeetingStatus(meetingId: string, aiStatus: string, aiError?: string | null): Promise<void> {
    const data: Prisma.MeetingUpdateInput = { aiCalled: true, aiStatus };
    if (aiError !== undefined) {
      data.aiError = aiError;
    } else if (aiStatus === 'processing' || aiStatus === 'queued') {
      data.aiError = null;
    }
    await this.prisma.meeting
      .update({
        where: { id: meetingId },
        data,
      })
      .catch(() => undefined);
  }

  deriveFailureReason(body: Record<string, unknown>): string | null {
    const candidates = [
      body['ai_error'],
      body['transcript_error'],
      body['vad_error'],
      body['db_error'],
      body['ai_skip_reason'],
    ];
    for (const value of candidates) {
      const text = String(value ?? '').trim();
      if (text) return text.slice(0, 4000);
    }
    const status = String(body['ai_status'] ?? '').trim();
    if (status === 'error') return 'Le pipeline IA a échoué sans raison détaillée.';
    return null;
  }

  deriveIngestAiStatus(body: Record<string, unknown>): string {
    const transcript = String(body['transcript'] ?? '').trim();
    if (transcript.length > 0) {
      return 'ok';
    }
    const aiCalled = body['ai_called'] === true;
    if (!aiCalled) {
      return String(body['ai_skip_reason'] ?? '').trim() ? 'skipped' : 'no_ai';
    }
    const hasArtifacts =
      body['audioArtifacts'] != null ||
      (Array.isArray(body['diarization_segments']) && body['diarization_segments'].length > 0);
    const hasSpeakerInfo =
      body['speaker_info'] != null &&
      typeof body['speaker_info'] === 'object' &&
      Object.keys(body['speaker_info'] as object).length > 0;
    if (hasArtifacts || hasSpeakerInfo) {
      return 'partial';
    }
    return 'error';
  }

  applyEmptyIaFieldsOnUpdate(updateData: Record<string, unknown>): void {
    updateData['transcript'] = null;
    updateData['diarizedTranscript'] = null;
    updateData['diarizationSegments'] = null;
    updateData['summary'] = null;
    updateData['structured'] = null;
  }

  async persistIngestResult(params: PersistIngestParams): Promise<string> {
    const {
      meetingId,
      filename,
      meetingDate,
      effectiveUserId,
      categoryId,
      effectiveSummaryModel,
      lang,
      body,
      timingsMs,
      stageEvents,
      requestStartMs,
      storedAudioArtifacts,
    } = params;
    const dbStartMs = Date.now();
    const persistedLang = resolvePersistedMeetingLang(
      lang,
      body.detected_language as string | undefined,
    );
    const createData: Prisma.MeetingUncheckedCreateInput = {
      id: meetingId,
      title: (body.title as string) ?? '',
      file: filename,
      participants: String(body.participants ?? ''),
      lang: persistedLang,
      meetingDate,
      userId: effectiveUserId,
      categoryId,
      summaryModel: effectiveSummaryModel,
      transcript: body.transcript as string | undefined,
      detectedLanguage: body.detected_language as string | undefined,
      transcriptProcessingSeconds: body.transcript_processing_seconds as number | undefined,
      diarizedTranscript: body.diarized_transcript as object | undefined,
      diarizationSegments: body.diarization_segments as object | undefined,
      summary: body.summary as object | undefined,
      structured: body.structured as object | undefined,
      aiCalled: body.ai_called as boolean | undefined,
      aiStatus: body.ai_status as string | undefined,
    };
    const updateData: Prisma.MeetingUncheckedUpdateInput = {
      title: (body.title as string) ?? undefined,
      file: filename,
      participants: String(body.participants ?? ''),
      lang: persistedLang,
      meetingDate,
      userId: effectiveUserId,
      categoryId,
      summaryModel: effectiveSummaryModel,
      transcript: body.transcript as string | undefined,
      detectedLanguage: body.detected_language as string | undefined,
      transcriptProcessingSeconds: body.transcript_processing_seconds as number | undefined,
      diarizedTranscript: body.diarized_transcript as object | undefined,
      diarizationSegments: body.diarization_segments as object | undefined,
      summary: body.summary as object | undefined,
      structured: body.structured as object | undefined,
      aiCalled: body.ai_called as boolean | undefined,
      aiStatus: body.ai_status as string | undefined,
    };
    if (body.speaker_info !== undefined) {
      createData.speakerInfo = body.speaker_info as object;
      updateData.speakerInfo = body.speaker_info as object;
    }
    if (storedAudioArtifacts !== undefined) {
      createData.audioArtifacts = storedAudioArtifacts;
      updateData.audioArtifacts = storedAudioArtifacts;
    }
    const captureMeta = body.capture_metadata as object | undefined;
    const preprocessMeta = body.preprocess_meta as object | undefined;
    if (captureMeta || preprocessMeta) {
      const existingStructured =
        body.structured && typeof body.structured === 'object'
          ? (body.structured as Record<string, unknown>)
          : {};
      const mergedStructured = {
        ...existingStructured,
        ...(captureMeta ? { capture_metadata: captureMeta } : {}),
        ...(preprocessMeta ? { preprocess_meta: preprocessMeta } : {}),
      };
      createData.structured = mergedStructured;
      updateData.structured = mergedStructured;
    }

    const finalAiStatus = String(body.ai_status ?? 'error');
    createData.aiStatus = finalAiStatus;
    updateData.aiStatus = finalAiStatus;
    const failureReason = finalAiStatus === 'ok' ? null : this.deriveFailureReason(body);
    createData.aiError = failureReason;
    updateData.aiError = failureReason;
    if (finalAiStatus !== 'ok' && !String(body.transcript ?? '').trim()) {
      this.applyEmptyIaFieldsOnUpdate(updateData);
    }

    await this.prisma.meeting.upsert({
      where: { id: meetingId },
      create: createData,
      update: updateData,
    });
    timingsMs.db = elapsedMs(dbStartMs);
    timingsMs.total = elapsedMs(requestStartMs);
    const dbEvent = stageEvents[stageEvents.length - 1];
    dbEvent.ended_at_ms = Date.now();
    dbEvent.ok = true;
    body.processing_metrics = { timings_ms: timingsMs, stages: stageEvents };
    return finalAiStatus;
  }
}
