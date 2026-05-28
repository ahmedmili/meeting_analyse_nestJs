import { Injectable, Logger } from '@nestjs/common';
import { existsSync } from 'fs';
import { readFile, writeFile } from 'fs/promises';
import { basename, join, resolve } from 'path';
import { AiService } from '../../ai/ai.service';
import { PrismaService } from '../../prisma/prisma.service';
import { MeetingProgressService } from '../progress/meeting-progress.service';
import {
  buildSummaryTemplate,
  elapsedMs,
  resolveIngestSummaryBody,
  resolvePersistedMeetingLang,
  resolveStructuredLanguage,
  resolveWhisperxLanguage,
  resolveWhisperxSpeakerOpts,
  retryAsync,
} from './meeting-pipeline-helpers.util';
import { enrichSpeakersAfterDiarization } from './meeting-speaker-enrichment.util';
import {
  buildTranscriptAndDiarizedFromWhisperx,
  mergeMfccEmbeddingsIntoWhisperxSpeakers,
  whisperxToDiarizationResultLike,
  whisperxToDiarizationSegments,
} from './whisperx-pipeline-mapper.util';
import { convertAnyAudioToWav, ensureMeetingStorageDir, MEETING_STORAGE_DIR } from '../shared';

function sanitizeAsrText(text: string): string {
  return String(text ?? '')
    .replace(/<\|.*?\|>/g, ' ')
    .replace(/[^\p{L}\p{N}\p{P}\p{Zs}\n]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export type MeetingIngestUploadParams = {
  file: Express.Multer.File;
  effectiveUserId: string;
  effectiveSummaryModel: string;
  title: string;
  meetingDate: string;
  categoryId: string;
  lang: string;
  actualFormat: string;
  format: string;
  clientMeetingId: string;
  expectedSpeakers?: number;
};

@Injectable()
export class MeetingIngestService {
  private static readonly AI_RETRIES = 1;
  /** Summarize/structured: no retry — model load timeouts would double wait on single-worker Python. */
  private static readonly AI_LIGHT_RETRIES = 0;
  private static readonly MAX_CONCURRENT_INGEST =
    Number.parseInt(process.env.MEETING_INGEST_CONCURRENCY ?? '2', 10) || 2;
  private static readonly QUEUE_WAIT_TIMEOUT_MS =
    Number.parseInt(process.env.MEETING_INGEST_QUEUE_TIMEOUT_MS ?? '180000', 10) || 180000;
  private readonly logger = new Logger(MeetingIngestService.name);
  private readonly activeReprocessRuns = new Map<string, string>();

  constructor(
    private readonly aiService: AiService,
    private readonly prisma: PrismaService,
    private readonly meetingProgress: MeetingProgressService,
  ) {}

  private logStructured(
    level: 'log' | 'warn' | 'error',
    event: string,
    meetingId: string,
    extra: Record<string, unknown> = {},
  ): void {
    const payload = {
      ts: new Date().toISOString(),
      event,
      meeting_id: meetingId,
      ...extra,
    };
    const line = JSON.stringify(payload);
    if (level === 'error') this.logger.error(line);
    else if (level === 'warn') this.logger.warn(line);
    else this.logger.log(line);
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  startReprocessRun(meetingId: string): string {
    const runId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    this.activeReprocessRuns.set(meetingId, runId);
    return runId;
  }

  private isCurrentReprocessRun(meetingId: string, runId: string): boolean {
    return this.activeReprocessRuns.get(meetingId) === runId;
  }

  private finishReprocessRun(meetingId: string, runId: string): void {
    if (this.isCurrentReprocessRun(meetingId, runId)) {
      this.activeReprocessRuns.delete(meetingId);
    }
  }

  private async waitForProcessingCapacity(meetingId: string): Promise<void> {
    const startedAt = Date.now();
    while (Date.now() - startedAt < MeetingIngestService.QUEUE_WAIT_TIMEOUT_MS) {
      const processing = await this.prisma.meeting.count({
        where: { aiStatus: 'processing' },
      });
      if (processing <= MeetingIngestService.MAX_CONCURRENT_INGEST) {
        return;
      }
      this.logStructured('warn', 'processing_capacity_wait', meetingId, {
        processing,
        max: MeetingIngestService.MAX_CONCURRENT_INGEST,
      });
      await this.sleep(750);
    }
    throw new Error('Processing queue timeout');
  }

  private async acquireIngestSlot(meetingId: string): Promise<void> {
    const startedAt = Date.now();
    while (Date.now() - startedAt < MeetingIngestService.QUEUE_WAIT_TIMEOUT_MS) {
      const processing = await this.prisma.meeting.count({
        where: { aiStatus: 'processing' },
      });
      if (processing < MeetingIngestService.MAX_CONCURRENT_INGEST) {
        const claim = await this.prisma.meeting.updateMany({
          where: { id: meetingId, aiStatus: 'queued' },
          data: { aiStatus: 'processing', aiCalled: true },
        });
        if (claim.count > 0) {
          return;
        }
      }
      await this.sleep(750);
    }
    throw new Error('Ingest queue timeout');
  }

  private async markMeetingStatus(meetingId: string, aiStatus: string): Promise<void> {
    await this.prisma.meeting
      .update({
        where: { id: meetingId },
        data: { aiCalled: true, aiStatus },
      })
      .catch(() => undefined);
  }

  /**
   * Statut IA final après pipeline : ok si transcript persisté, partial si artefacts
   * sans texte, error si échec WhisperX / transcription vide.
   */
  private deriveIngestAiStatus(body: Record<string, unknown>): string {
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
    if (body['transcript_error']) {
      return 'error';
    }
    return 'error';
  }

  /** Efface les champs IA en BDD uniquement si cette ingestion n’a pas produit de transcript. */
  private applyEmptyIaFieldsOnUpdate(updateData: Record<string, unknown>): void {
    updateData['transcript'] = null;
    updateData['diarizedTranscript'] = null;
    updateData['diarizationSegments'] = null;
    updateData['summary'] = null;
    updateData['structured'] = null;
  }

  private isOverlapSeparationEnabled(): boolean {
    const v = (process.env.OVERLAP_SEPARATION_ENABLED ?? '').toLowerCase();
    return v === '1' || v === 'true' || v === 'yes';
  }

  private async updateMeetingAudioArtifactsPhase2(
    meetingId: string,
    storageDirAbs: string,
    fullWavBasename: string,
    diarizationSegments: unknown[],
    overlapNeedsBranch: boolean,
  ): Promise<void> {
    const res = await this.aiService.runPhase2AudioArtifactsFromDisk({
      meetingId,
      storageDirAbs,
      fullWavBasename,
      diarizationSegments,
      overlapNeedsBranch,
    });
    if (res?.ok && res.manifest) {
      await this.prisma.meeting
        .update({
          where: { id: meetingId },
          data: { audioArtifacts: res.manifest as object },
        })
        .catch(() => undefined);
      this.logStructured('log', 'audio_artifacts_phase2_done', meetingId, {});
    } else {
      this.logStructured('warn', 'audio_artifacts_phase2_skip', meetingId, {
        error: res?.error ?? 'unknown',
      });
    }
  }

  /**
   * Phase 1 clips + manifest; prepares Phase 2 follow-up when env allows.
   * Used by ingest and POST …/reprocess.
   */
  async exportAudioArtifactsPhase1(
    meetingId: string,
    wavBuffer: Buffer,
    fullWavBasename: string,
    diarize: {
      ok?: boolean;
      diarization_segments?: unknown;
      overlap?: { needs_overlap_branch?: boolean };
    } | null,
  ): Promise<{
    manifest: object | undefined;
    phase2FollowUp: { segments: unknown[]; overlapNeedsBranch: boolean } | undefined;
  }> {
    if (
      !diarize?.ok ||
      !Array.isArray(diarize.diarization_segments) ||
      diarize.diarization_segments.length === 0
    ) {
      return { manifest: undefined, phase2FollowUp: undefined };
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
          runPhase2: false,
          overlapNeedsBranch: diarize?.overlap?.needs_overlap_branch === true,
        }),
      MeetingIngestService.AI_RETRIES,
      (attempt, error) => {
        this.logStructured('warn', 'ai_retry', meetingId, {
          stage: 'audio_artifacts_phase1',
          attempt,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );

    if (art?.ok && art.manifest) {
      let phase2FollowUp: { segments: unknown[]; overlapNeedsBranch: boolean } | undefined;
      if (this.isOverlapSeparationEnabled()) {
        phase2FollowUp = {
          segments,
          overlapNeedsBranch: true,
        };
      }
      return { manifest: art.manifest as object, phase2FollowUp };
    }
    if (art && !art.ok) {
      this.logStructured('warn', 'audio_artifacts_phase1_failed', meetingId, {
        error: art.error ?? 'unknown',
      });
    }
    return { manifest: undefined, phase2FollowUp: undefined };
  }

  /** Non-blocking Phase 2 separation after DB persist (ingest + reprocess). */
  scheduleArtifactsPhase2Async(
    meetingId: string,
    fullWavBasename: string,
    phase2FollowUp: { segments: unknown[]; overlapNeedsBranch: boolean } | undefined,
  ): void {
    if (!phase2FollowUp || !this.aiService.isAvailable()) return;
    void this.updateMeetingAudioArtifactsPhase2(
      meetingId,
      resolve(MEETING_STORAGE_DIR),
      fullWavBasename,
      phase2FollowUp.segments,
      phase2FollowUp.overlapNeedsBranch,
    ).catch((err: unknown) =>
      this.logStructured('warn', 'audio_artifacts_phase2_async', meetingId, {
        error: err instanceof Error ? err.message : String(err),
      }),
    );
  }

  /**
   * Cœur du pipeline IA : appelle WhisperX (transcription + diarization) et MFCC
   * (embeddings pour matching profils) en parallèle, fusionne les embeddings,
   * enrichit via Prisma, produit transcript + diarized_transcript + structured
   * et exporte les artefacts audio Phase1 (Phase2 planifié plus tard si activé).
   *
   * Met à jour `body` en place (mêmes clés que l'ancienne pipeline pour ne pas
   * casser le frontend Angular ni la persistance Prisma).
   */
  async applyWhisperxPipeline(
    meetingId: string,
    wavBuffer: Buffer,
    filename: string,
    whisperxLanguage: string | undefined,
    meetingDate: string,
    expectedSpeakers: number | undefined,
    body: Record<string, unknown>,
    timingsMs: Record<string, number>,
    stageEvents: Array<{
      stage: string;
      started_at_ms: number;
      ended_at_ms?: number;
      ok?: boolean;
      error?: string;
    }>,
  ): Promise<{
    phase2FollowUp: { segments: unknown[]; overlapNeedsBranch: boolean } | undefined;
    storedAudioArtifacts: object | undefined;
  }> {
    let phase2FollowUp: { segments: unknown[]; overlapNeedsBranch: boolean } | undefined;
    let storedAudioArtifacts: object | undefined;

    const parallelStart = Date.now();
    stageEvents.push({ stage: 'whisperx_pipeline', started_at_ms: parallelStart });
    stageEvents.push({ stage: 'diarize_mfcc', started_at_ms: parallelStart });
    this.meetingProgress.emit(meetingId, {
      step: 'who_speaks',
      message:
        'Nous analysons les locuteurs et transcrivons chaque intervention (pipeline WhisperX)…',
    });
    // Sequential by default: parallel WhisperX + /diarize races on torch/torchvision (Windows).
    const speakerOpts = resolveWhisperxSpeakerOpts(expectedSpeakers);
    const runWhisperx = () =>
      retryAsync(
        () =>
          this.aiService.runWhisperxPipeline(wavBuffer, filename, whisperxLanguage, speakerOpts),
        MeetingIngestService.AI_RETRIES,
        (attempt, error) => {
          this.logStructured('warn', 'ai_retry', meetingId, {
            stage: 'whisperx_pipeline',
            attempt,
            error: error instanceof Error ? error.message : String(error),
          });
        },
      );
    const runDiarize = () =>
      retryAsync(
        () => this.aiService.runDiarize(wavBuffer, filename, expectedSpeakers),
        MeetingIngestService.AI_RETRIES,
        (attempt, error) => {
          this.logStructured('warn', 'ai_retry', meetingId, {
            stage: 'diarize_mfcc',
            attempt,
            error: error instanceof Error ? error.message : String(error),
          });
        },
      );

    const parallelWxDiarize =
      (process.env.PARALLEL_WHISPERX_DIARIZE ?? '').trim().toLowerCase() === 'true';
    let whisperx: Awaited<ReturnType<typeof runWhisperx>>;
    let diarize: Awaited<ReturnType<typeof runDiarize>>;
    if (parallelWxDiarize) {
      [whisperx, diarize] = await Promise.all([runWhisperx(), runDiarize()]);
    } else {
      this.meetingProgress.emit(meetingId, {
        step: 'whisperx',
        message:
          'Transcription WhisperX en cours (5 à 15 min selon la durée de l’audio, ne fermez pas l’application)…',
      });
      whisperx = await runWhisperx();
      if (whisperx?.ok) {
        this.meetingProgress.emit(meetingId, {
          step: 'diarize',
          message: 'Transcription terminée. Analyse des voix et rapprochement des profils…',
        });
      } else {
        this.meetingProgress.emit(meetingId, {
          step: 'diarize',
          message: 'WhisperX incomplet — tentative d’analyse des voix en secours…',
        });
      }
      diarize = await runDiarize();
    }
    const parallelElapsed = elapsedMs(parallelStart);
    timingsMs.whisperx_pipeline = parallelElapsed;
    timingsMs.diarize_mfcc = parallelElapsed;
    timingsMs.transcribe_diarize = parallelElapsed;
    const endedAt = Date.now();
    const wxEv = stageEvents.find((e) => e.stage === 'whisperx_pipeline');
    const diaEv = stageEvents.find((e) => e.stage === 'diarize_mfcc');
    if (wxEv) {
      wxEv.ended_at_ms = endedAt;
      wxEv.ok = !!whisperx?.ok;
      if (!whisperx?.ok) wxEv.error = whisperx?.error;
    }
    if (diaEv) {
      diaEv.ended_at_ms = endedAt;
      diaEv.ok = !!diarize?.ok;
      if (!diarize?.ok) diaEv.error = diarize?.error;
    }

    const enrichedSpeakerInfo = mergeMfccEmbeddingsIntoWhisperxSpeakers(
      whisperx?.segments ?? [],
      diarize ?? null,
    );
    const derivedDiarizationSegments = whisperxToDiarizationSegments(whisperx ?? undefined);
    const diarizeLike = whisperxToDiarizationResultLike(whisperx ?? undefined, enrichedSpeakerInfo);

    if (whisperx?.ok) {
      body.diarization_segments = derivedDiarizationSegments;
      body.speaker_info = enrichedSpeakerInfo;
    }

    if (whisperx?.ok && Object.keys(enrichedSpeakerInfo).length > 0) {
      this.meetingProgress.emit(meetingId, {
        step: 'match_names',
        message:
          'Nous comparons ces voix avec les personnes que vous avez déjà identifiées lors d’enregistrements précédents…',
      });
    }

    const enriched = await enrichSpeakersAfterDiarization(this.prisma, diarizeLike);
    if (enriched.speaker_matching) {
      body.speaker_matching = enriched.speaker_matching;
    }
    if (enriched.unknown_speakers.length > 0) {
      body.unknown_speakers = enriched.unknown_speakers;
    }
    if (enriched.pending_speaker_matches.length > 0) {
      body.pending_speaker_matches = enriched.pending_speaker_matches;
    }
    body.participants = enriched.participants;
    const { nameMap } = enriched;
    const identityBySpeaker = Object.fromEntries(
      (enriched.pending_speaker_matches ?? []).map((m) => [
        m.speaker_id,
        {
          identity_confidence:
            m.match_percent != null ? Number((m.match_percent / 100).toFixed(4)) : null,
          identity_mode: m.identity_mode,
        },
      ]),
    ) as Record<
      string,
      { identity_confidence: number | null; identity_mode: 'auto_assign' | 'suggest' | 'needs_review' }
    >;

    if (whisperx?.ok && derivedDiarizationSegments.length > 0) {
      stageEvents.push({ stage: 'audio_artifacts_phase1', started_at_ms: Date.now() });
      const artStart = Date.now();
      const { manifest, phase2FollowUp: p2 } = await this.exportAudioArtifactsPhase1(
        meetingId,
        wavBuffer,
        filename,
        {
          ok: true,
          diarization_segments: derivedDiarizationSegments,
          overlap: undefined,
        },
      );
      phase2FollowUp = p2;
      timingsMs.audio_artifacts_phase1 = elapsedMs(artStart);
      const artEv = stageEvents[stageEvents.length - 1];
      artEv.ended_at_ms = Date.now();
      artEv.ok = manifest != null;
      if (manifest) {
        storedAudioArtifacts = manifest as object;
        body.audioArtifacts = storedAudioArtifacts;
      }
    }

    stageEvents.push({ stage: 'transcribe', started_at_ms: Date.now() });
    this.meetingProgress.emit(meetingId, {
      step: 'transcribe',
      message: 'Nous finalisons le texte et les points clés…',
    });
    const transcribeEv = stageEvents[stageEvents.length - 1];

    if (whisperx?.ok) {
      const { transcriptText, diarizedRows } = buildTranscriptAndDiarizedFromWhisperx(
        whisperx ?? undefined,
        sanitizeAsrText,
        nameMap,
        identityBySpeaker,
      );
      body.detected_language = whisperx.language ?? whisperxLanguage;
      const elapsedWx = whisperx.metrics?.elapsed_s;
      body.transcript_processing_seconds =
        typeof elapsedWx === 'number' ? elapsedWx : timingsMs.whisperx_pipeline / 1000;

      if (transcriptText.length > 0) {
        body.transcript = transcriptText;
        body.diarized_transcript = diarizedRows;

        const summarizeStartMs = Date.now();
        const structuredLang = resolveStructuredLanguage(
          body.detected_language as string | undefined,
          whisperxLanguage,
        );
        stageEvents.push({ stage: 'structured', started_at_ms: Date.now() });
        stageEvents.push({ stage: 'summarize', started_at_ms: Date.now() });
        this.meetingProgress.emit(meetingId, {
          step: 'summary',
          message: 'Nous rédigeons le résumé et les points clés…',
        });
        const sumEv = stageEvents.find((e) => e.stage === 'summarize');
        const summarize = await this.aiService.runSummarize(transcriptText, structuredLang);
        if (sumEv) {
          sumEv.ended_at_ms = Date.now();
          sumEv.ok = !!summarize?.ok;
        }
        this.meetingProgress.emit(meetingId, {
          step: 'highlights',
          message: 'Nous repérons les points importants, les actions à suivre et les décisions…',
        });
        const structured = await retryAsync(
          () => this.aiService.runStructured(transcriptText, structuredLang),
          MeetingIngestService.AI_LIGHT_RETRIES,
          (attempt, error) => {
            this.logStructured('warn', 'ai_retry', meetingId, {
              stage: 'structured',
              attempt,
              error: error instanceof Error ? error.message : String(error),
            });
          },
        );
        timingsMs.summarize_structured = elapsedMs(summarizeStartMs);
        const structEv = stageEvents.find((e) => e.stage === 'structured');
        if (structEv) {
          structEv.ended_at_ms = Date.now();
          structEv.ok = !!structured?.ok;
        }

        const summaryBody = resolveIngestSummaryBody(transcriptText, summarize);
        body.summary = buildSummaryTemplate(
          body.title as string,
          meetingDate,
          String(body.participants ?? ''),
          {
            context: summaryBody.context,
            key_points: summaryBody.key_points,
          },
          summaryBody.modelUsed,
        );

        if (structured?.ok) {
          body.structured = {
            key_points: structured.key_points ?? [],
            actions: structured.actions ?? [],
            decisions: structured.decisions ?? [],
          };
        }

        transcribeEv.ended_at_ms = Date.now();
        transcribeEv.ok = true;
      } else {
        body.transcript_error =
          'Transcription vide : aucun texte exploitable dans les segments du pipeline WhisperX.';
        transcribeEv.ended_at_ms = Date.now();
        transcribeEv.ok = false;
      }
    } else {
      body.transcript_error = whisperx?.error ?? 'Échec pipeline WhisperX côté service IA';
      transcribeEv.ended_at_ms = Date.now();
      transcribeEv.ok = false;
    }

    return { phase2FollowUp, storedAudioArtifacts };
  }

  /**
   * Pipeline complet: conversion WAV, WhisperX + MFCC diarize (parallèle),
   * structured, upsert Prisma, réponse client.
   */
  async ingestFromUpload(p: MeetingIngestUploadParams): Promise<Record<string, unknown>> {
    const {
      file,
      effectiveUserId,
      effectiveSummaryModel,
      title,
      meetingDate,
      categoryId,
      lang,
      actualFormat,
      format,
      clientMeetingId,
      expectedSpeakers,
    } = p;
    const requestStartMs = Date.now();
    const timingsMs: Record<string, number> = {};
    let storedAudioArtifacts: object | undefined;
    let phase2FollowUp: { segments: unknown[]; overlapNeedsBranch: boolean } | undefined;
    try {
      await this.markMeetingStatus(clientMeetingId, 'queued');
      await this.acquireIngestSlot(clientMeetingId);
      ensureMeetingStorageDir();
      const ext = '.wav';
      const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
      const filename = `meeting-${unique}${ext}`;
      const filePath = join(MEETING_STORAGE_DIR, filename);
      const wavBuffer = await convertAnyAudioToWav(file.buffer);
      await writeFile(filePath, wavBuffer);

      const meetingId = (clientMeetingId ?? '').trim() || `meeting-${unique}`;
      this.logStructured('log', 'meeting_received', meetingId, {
        file: filename,
        received_format: (actualFormat || format || file.mimetype || '').toLowerCase(),
        audio_bytes: file.buffer.length,
        stored_audio_bytes: wavBuffer.length,
      });
      this.meetingProgress.emit(meetingId, {
        step: 'received',
        message: 'Votre enregistrement a bien été reçu.',
      });
      const stageEvents: Array<{
        stage: string;
        started_at_ms: number;
        ended_at_ms?: number;
        ok?: boolean;
        error?: string;
      }> = [];
      const body: Record<string, unknown> = {
        meeting_id: meetingId,
        id: meetingId,
        title: title ?? `Enregistrement ${new Date().toISOString()}`,
        file: filename,
        participants: '',
        meeting_date: meetingDate,
        user_id: effectiveUserId,
        category_id: categoryId,
        summary_model: effectiveSummaryModel,
        lang: lang ?? 'auto',
      };

      const extLower = ext.toLowerCase();
      const aiSupportedExt = ['.wav', '.webm', '.mp3', '.ogg', '.m4a', '.flac', '.mp4'];
      if (this.aiService.isAvailable() && aiSupportedExt.includes(extLower)) {
        const aiHealthy = await this.aiService.checkHealth();
        if (!aiHealthy) {
          this.logStructured('warn', 'ai_health_unreachable', meetingId, {
            hint: 'POST /health failed; pipeline may still be attempted',
          });
        }
        body.ai_called = true;
        body.ai_status = 'processing';
        const whisperxLanguage = resolveWhisperxLanguage(lang);

        const up = await this.applyWhisperxPipeline(
          meetingId,
          wavBuffer,
          filename,
          whisperxLanguage,
          meetingDate,
          expectedSpeakers,
          body,
          timingsMs,
          stageEvents,
        );
        phase2FollowUp = up.phase2FollowUp;
        storedAudioArtifacts = up.storedAudioArtifacts;
        if (storedAudioArtifacts !== undefined) {
          body.audioArtifacts = storedAudioArtifacts;
        }
        body.ai_status = this.deriveIngestAiStatus(body);
      } else {
        body.ai_called = false;
        body.ai_skip_reason = !this.aiService.isAvailable()
          ? 'AI_SERVICE_URL not set'
          : `format ${ext} not supported for AI (use wav, webm, mp3, ogg, m4a)`;
        body.ai_status = this.deriveIngestAiStatus(body);
      }

      stageEvents.push({ stage: 'db_save', started_at_ms: Date.now() });
      this.meetingProgress.emit(meetingId, {
        step: 'saving',
        message: 'Nous enregistrons la réunion et le compte-rendu dans votre espace…',
      });
      try {
        const dbStartMs = Date.now();
        const persistedLang = resolvePersistedMeetingLang(
          lang,
          body.detected_language as string | undefined,
        );
        const createData: any = {
          id:                          meetingId,
          title:                       (body.title as string) ?? '',
          file:                        filename,
          participants:                String(body.participants ?? ''),
          lang:                        persistedLang,
          meetingDate:                 meetingDate,
          userId:                      effectiveUserId,
          categoryId:                  categoryId,
          summaryModel:                effectiveSummaryModel,
          transcript:                  (body.transcript as string | undefined),
          detectedLanguage:            (body.detected_language as string | undefined),
          transcriptProcessingSeconds: (body.transcript_processing_seconds as number | undefined),
          diarizedTranscript:          (body.diarized_transcript as object | undefined),
          diarizationSegments:         (body.diarization_segments as object | undefined),
          summary:                     (body.summary as object | undefined),
          structured:                  (body.structured as object | undefined),
          aiCalled:                    (body.ai_called as boolean | undefined),
          aiStatus:                    (body.ai_status as string | undefined),
        };
        const updateData: any = {
          title:                       (body.title as string) ?? undefined,
          file:                        filename,
          participants:                String(body.participants ?? ''),
          lang:                        persistedLang,
          meetingDate:                 meetingDate,
          userId:                      effectiveUserId,
          categoryId:                  categoryId,
          summaryModel:                effectiveSummaryModel,
          transcript:                  (body.transcript as string | undefined),
          detectedLanguage:            (body.detected_language as string | undefined),
          transcriptProcessingSeconds: (body.transcript_processing_seconds as number | undefined),
          diarizedTranscript:          (body.diarized_transcript as object | undefined),
          diarizationSegments:         (body.diarization_segments as object | undefined),
          summary:                     (body.summary as object | undefined),
          structured:                  (body.structured as object | undefined),
          aiCalled:                    (body.ai_called as boolean | undefined),
          aiStatus:                    (body.ai_status as string | undefined),
        };
        if (body.speaker_info !== undefined) {
          createData.speakerInfo = body.speaker_info as object;
          updateData.speakerInfo = body.speaker_info as object;
        }
        if (storedAudioArtifacts !== undefined) {
          createData.audioArtifacts = storedAudioArtifacts;
          updateData.audioArtifacts = storedAudioArtifacts;
        }

        const finalAiStatus = String(body.ai_status ?? 'error');
        createData.aiStatus = finalAiStatus;
        updateData.aiStatus = finalAiStatus;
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
        stageEvents[stageEvents.length - 1].ended_at_ms = Date.now();
        stageEvents[stageEvents.length - 1].ok = true;
        body.processing_metrics = { timings_ms: timingsMs, stages: stageEvents };
        this.logStructured('log', 'meeting_saved', meetingId, {
          ai_called: body.ai_called ?? false,
          ai_status: finalAiStatus,
          transcript_len: String(body.transcript ?? '').length,
          timings_ms: timingsMs,
        });

        const ingestSucceeded = finalAiStatus === 'ok';
        if (ingestSucceeded) {
          this.meetingProgress.emit(meetingId, {
            step: 'saved',
            message: 'C’est terminé : votre réunion est enregistrée.',
            done: true,
          });
        } else if (finalAiStatus === 'partial') {
          this.meetingProgress.emit(meetingId, {
            step: 'partial',
            message:
              'Réunion enregistrée, mais la transcription est vide. Relancez le traitement depuis l’historique.',
            done: true,
          });
        } else {
          this.meetingProgress.emit(meetingId, {
            step: 'error',
            message:
              String(body.transcript_error ?? '') ||
              'L’analyse IA n’a pas produit de transcription. Réessayez ou relancez le traitement.',
            done: true,
          });
        }

        if (ingestSucceeded) {
          this.scheduleArtifactsPhase2Async(meetingId, filename, phase2FollowUp);
        } else if (finalAiStatus === 'partial' && phase2FollowUp) {
          this.scheduleArtifactsPhase2Async(meetingId, filename, phase2FollowUp);
        }
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        const code = (e as any)?.code ?? '';
        const meta = (e as any)?.meta ?? {};
        this.logger.error(`[DB] Sauvegarde échouée pour ${meetingId} — ${code} ${msg}`, (e as any)?.stack);
        body.db_error = `${code} ${msg} ${JSON.stringify(meta)}`;
        timingsMs.total = elapsedMs(requestStartMs);
        stageEvents[stageEvents.length - 1].ended_at_ms = Date.now();
        stageEvents[stageEvents.length - 1].ok = false;
        stageEvents[stageEvents.length - 1].error = msg;
        body.processing_metrics = { timings_ms: timingsMs, stages: stageEvents };
        this.logStructured('error', 'meeting_save_failed', meetingId, {
          code,
          error: msg,
          timings_ms: timingsMs,
        });
        this.meetingProgress.emit(meetingId, {
          step: 'error',
          message: 'L’enregistrement n’a pas pu être sauvegardé. Vous pouvez réessayer.',
          done: true,
        });
        await this.markMeetingStatus(meetingId, 'error');
      }
      return body;
    } finally {
      // Slot is represented by aiStatus=processing and released by final status transition.
    }
  }

  /** Background reprocess from stored WAV — emits SSE progress with done:true on completion. */
  async reprocessFromStoredAudio(meetingId: string, runId: string): Promise<void> {
    const meeting = await this.prisma.meeting.findUnique({ where: { id: meetingId } });
    if (!meeting?.file) {
      if (this.isCurrentReprocessRun(meetingId, runId)) {
        await this.markMeetingStatus(meetingId, 'error');
        this.meetingProgress.emit(meetingId, {
          step: 'error',
          message: 'Fichier audio introuvable pour le retraitement.',
          done: true,
        });
        this.finishReprocessRun(meetingId, runId);
      }
      return;
    }

    const filePath = join(MEETING_STORAGE_DIR, basename(meeting.file.replace(/\\/g, '/')));
    if (!existsSync(filePath)) {
      if (this.isCurrentReprocessRun(meetingId, runId)) {
        await this.markMeetingStatus(meetingId, 'error');
        this.meetingProgress.emit(meetingId, {
          step: 'error',
          message: 'Fichier audio introuvable sur le serveur.',
          done: true,
        });
        this.finishReprocessRun(meetingId, runId);
      }
      return;
    }

    const wavBuffer = await readFile(filePath);
    const filename = basename(filePath);
    const whisperxLanguage = resolveWhisperxLanguage(meeting.detectedLanguage ?? meeting.lang);

    const body: Record<string, unknown> = {
      ai_called: true,
      ai_status: 'processing',
      title: meeting.title ?? 'Réunion',
    };

    try {
      await this.waitForProcessingCapacity(meetingId);
      if (!this.isCurrentReprocessRun(meetingId, runId)) return;

      this.meetingProgress.emit(meetingId, {
        step: 'load_audio',
        message: 'Fichier existant chargé. Relance du pipeline IA…',
      });

      const timingsMs: Record<string, number> = {};
      const stageEvents: Array<{
        stage: string;
        started_at_ms: number;
        ended_at_ms?: number;
        ok?: boolean;
        error?: string;
      }> = [];

      const up = await this.applyWhisperxPipeline(
        meetingId,
        wavBuffer,
        filename,
        whisperxLanguage,
        meeting.meetingDate ?? '',
        undefined,
        body,
        timingsMs,
        stageEvents,
      );

      if (!this.isCurrentReprocessRun(meetingId, runId)) return;

      const transcriptText = String(body['transcript'] ?? '').trim();
      if (!transcriptText) {
        throw new Error(
          String(body['transcript_error'] ?? '') || 'Échec pipeline WhisperX (transcript vide)',
        );
      }

      this.meetingProgress.emit(meetingId, {
        step: 'save',
        message: 'Nous sauvegardons les résultats dans la réunion existante…',
      });

      const participantsForSummary =
        String(body['participants'] ?? '').trim() || String(meeting.participants ?? '').trim();

      const updateData: Record<string, unknown> = {
        participants: participantsForSummary,
        transcript: body['transcript'],
        detectedLanguage: body['detected_language'],
        transcriptProcessingSeconds: body['transcript_processing_seconds'],
        diarizedTranscript: body['diarized_transcript'],
        diarizationSegments: body['diarization_segments'],
        summary: body['summary'],
        structured: body['structured'],
        aiCalled: true,
        aiStatus: 'reprocess_ok',
      };
      if (body['speaker_info'] !== undefined) {
        updateData.speakerInfo = body['speaker_info'];
      }
      if (up.storedAudioArtifacts !== undefined) {
        updateData.audioArtifacts = up.storedAudioArtifacts;
      }

      await this.prisma.meeting.update({
        where: { id: meetingId },
        data: updateData as object,
      });

      this.scheduleArtifactsPhase2Async(meetingId, filename, up.phase2FollowUp);

      this.meetingProgress.emit(meetingId, {
        step: 'saved',
        message: 'Traitement terminé. Les nouveaux résultats sont prêts.',
        done: true,
      });
    } catch (error) {
      if (!this.isCurrentReprocessRun(meetingId, runId)) return;
      const msg = error instanceof Error ? error.message : String(error);
      this.logStructured('error', 'reprocess_failed', meetingId, { error: msg });
      await this.prisma.meeting
        .update({
          where: { id: meetingId },
          data: { aiCalled: true, aiStatus: 'error' },
        })
        .catch(() => undefined);
      this.meetingProgress.emit(meetingId, {
        step: 'error',
        message: 'Le retraitement a échoué. Vérifiez les logs et réessayez.',
        done: true,
      });
    } finally {
      this.finishReprocessRun(meetingId, runId);
    }
  }
}
