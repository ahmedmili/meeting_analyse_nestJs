import { Injectable } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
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
  resolveStructuredLanguage,
  resolveWhisperxLanguage,
} from './meeting-pipeline-helpers.util';
import { enrichSpeakersAfterDiarization } from './meeting-speaker-enrichment.util';
import {
  buildTranscriptAndDiarizedFromWhisperx,
  mergeMfccEmbeddingsIntoWhisperxSpeakers,
  whisperxToDiarizationResultLike,
  whisperxToDiarizationSegments,
} from './whisperx-pipeline-mapper.util';
import {
  convertAnyAudioToWav,
  ensureMeetingStorageDir,
  MEETING_STORAGE_DIR,
  SavedMeetingAudio,
} from '../shared';
import { MeetingIngestQueueService } from './meeting-ingest-queue.service';
import { MeetingPersistenceService } from './meeting-persistence.service';
import { MeetingPipelineLogger } from './meeting-pipeline-logger.service';
import { MeetingArtifactService } from './meeting-artifact.service';
import { MeetingAiPipelineService } from './meeting-ai-pipeline.service';
import { MeetingReprocessService } from './meeting-reprocess.service';

function sanitizeAsrText(text: string): string {
  return String(text ?? '')
    .replace(/<\|.*?\|>/g, ' ')
    .replace(/[^\p{L}\p{N}\p{P}\p{Zs}\n]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export type MeetingIngestUploadParams = {
  file: Express.Multer.File;
  /** Optional pre-saved WAV — when supplied, ingest skips the convert+write step (audio is already on disk). */
  preparedAudio?: SavedMeetingAudio;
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
  captureMetadata?: {
    capture_preset?: string;
    capture_engine?: string;
    capture_sample_rate?: string;
  };
};

@Injectable()
export class MeetingIngestService {
  private static readonly AI_RETRIES = 1;
  /** Summarize/structured: no retry — model load timeouts would double wait on single-worker Python. */
  private static readonly AI_LIGHT_RETRIES = 0;
  constructor(
    private readonly aiService: AiService,
    private readonly prisma: PrismaService,
    private readonly meetingProgress: MeetingProgressService,
    private readonly queueService: MeetingIngestQueueService,
    private readonly persistence: MeetingPersistenceService,
    private readonly pipelineLogger: MeetingPipelineLogger,
    private readonly artifactService: MeetingArtifactService,
    private readonly aiPipeline: MeetingAiPipelineService,
    private readonly reprocessRuns: MeetingReprocessService,
  ) {}

  private logStructured(
    level: 'log' | 'warn' | 'error',
    event: string,
    meetingId: string,
    extra: Record<string, unknown> = {},
  ): void {
    this.pipelineLogger.structured(level, event, meetingId, extra);
  }

  startReprocessRun(meetingId: string): string {
    return this.reprocessRuns.startRun(meetingId);
  }

  private isCurrentReprocessRun(meetingId: string, runId: string): boolean {
    return this.reprocessRuns.isCurrentRun(meetingId, runId);
  }

  private finishReprocessRun(meetingId: string, runId: string): void {
    this.reprocessRuns.finishRun(meetingId, runId);
  }

  private async waitForProcessingCapacity(meetingId: string): Promise<void> {
    await this.queueService.waitForProcessingCapacity(meetingId);
  }

  private async acquireIngestSlot(meetingId: string): Promise<void> {
    await this.queueService.acquireIngestSlot(meetingId);
  }

  private async markMeetingStatus(
    meetingId: string,
    aiStatus: string,
    aiError?: string | null,
  ): Promise<void> {
    await this.persistence.markMeetingStatus(meetingId, aiStatus, aiError);
  }

  /**
   * Statut IA final après pipeline : ok si transcript persisté, partial si artefacts
   * sans texte, error si échec WhisperX / transcription vide.
   */
  private deriveIngestAiStatus(body: Record<string, unknown>): string {
    return this.persistence.deriveIngestAiStatus(body);
  }

  private deriveFailureReason(body: Record<string, unknown>): string | null {
    return this.persistence.deriveFailureReason(body);
  }

  /** Efface les champs IA en BDD uniquement si cette ingestion n’a pas produit de transcript. */
  private applyEmptyIaFieldsOnUpdate(updateData: Record<string, unknown>): void {
    this.persistence.applyEmptyIaFieldsOnUpdate(updateData);
  }

  /**
   * Phase 1 clips + manifest. Used by ingest and POST …/reprocess.
   */
  async exportAudioArtifactsPhase1(
    meetingId: string,
    wavBuffer: Buffer,
    fullWavBasename: string,
    diarize: {
      ok?: boolean;
      diarization_segments?: unknown;
    } | null,
  ): Promise<{ manifest: object | undefined }> {
    return this.artifactService.exportAudioArtifactsPhase1(
      meetingId,
      wavBuffer,
      fullWavBasename,
      diarize,
    );
  }

  private readOptionalNumber(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }
    if (typeof value === 'string' && value.trim()) {
      const parsed = Number.parseFloat(value);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
    return undefined;
  }

  private async waitForPipelineJob(meetingId: string, jobId: string) {
    const pollMs = Number.parseInt(process.env.MEETING_PIPELINE_JOB_POLL_MS ?? '3000', 10) || 3000;
    const maxMs =
      Number.parseInt(process.env.MEETING_PIPELINE_JOB_TIMEOUT_MS ?? '86400000', 10) || 86400000;
    const maxConsecutiveNulls =
      Number.parseInt(process.env.MEETING_PIPELINE_JOB_NULL_RETRIES ?? '20', 10) || 20;
    const startedAt = Date.now();
    let lastStep = '';
    let consecutiveNulls = 0;

    while (Date.now() - startedAt < maxMs) {
      const status = await this.aiService.getMeetingPipelineJobStatus(jobId);
      if (!status) {
        consecutiveNulls++;
        if (consecutiveNulls >= maxConsecutiveNulls) {
          throw new Error(`Job IA ${jobId} introuvable après ${maxConsecutiveNulls} tentatives consécutives`);
        }
        await new Promise((resolveSleep) => setTimeout(resolveSleep, pollMs));
        continue;
      }
      consecutiveNulls = 0;
      const state = String(status.state ?? '').toUpperCase();
      const step = String(status.step ?? state.toLowerCase());
      const message =
        String(status.message ?? '').trim() ||
        (state === 'PENDING'
          ? 'Job IA en file d’attente…'
          : state === 'STARTED'
            ? 'Worker IA démarré…'
            : 'Traitement IA en cours…');
      const progressMeta = status.progress as Record<string, unknown> | undefined;
      const progressPct = this.readOptionalNumber(status.progress_pct ?? progressMeta?.progress_pct);
      const speakerCount = this.readOptionalNumber(status.speaker_count ?? progressMeta?.speaker_count);
      const shouldEmit =
        step !== lastStep ||
        state === 'PROGRESS' ||
        progressPct != null ||
        speakerCount != null;
      if (shouldEmit) {
        this.meetingProgress.emit(meetingId, {
          step,
          message,
          ...(progressPct != null ? { progress_pct: progressPct } : {}),
          ...(speakerCount != null ? { speaker_count: speakerCount } : {}),
        });
        lastStep = step;
      }
      if (state === 'SUCCESS') {
        if (status.result?.whisperx != null || status.result?.diarize != null) {
          return status;
        }
        const resultRetries =
          Number.parseInt(process.env.MEETING_PIPELINE_JOB_RESULT_RETRIES ?? '5', 10) || 5;
        for (let attempt = 0; attempt < resultRetries; attempt++) {
          const full = await this.aiService.getMeetingPipelineJobResult(jobId);
          if (full?.state?.toUpperCase() === 'SUCCESS' && full.result) {
            return full;
          }
          await new Promise((resolveSleep) => setTimeout(resolveSleep, pollMs));
        }
        throw new Error(
          `Job IA ${jobId} terminé (SUCCESS) mais le résultat Celery est illisible après ${resultRetries} tentatives`,
        );
      }
      if (state === 'FAILURE' || state === 'REVOKED' || status.ok === false) {
        throw new Error(status.error || `Job IA ${jobId} terminé en état ${state}`);
      }
      await new Promise((resolveSleep) => setTimeout(resolveSleep, pollMs));
    }
    throw new Error(`Job IA ${jobId} trop long ou bloqué après ${Math.round(maxMs / 60000)} min`);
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
  /** Dispatch WhisperX + diarize via Celery, parallel, or sequential paths. */
  private async runTranscribeAndDiarize(
    meetingId: string,
    wavBuffer: Buffer,
    filename: string,
    whisperxLanguage: string | undefined,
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
    audioPath?: string,
  ): Promise<{
    whisperx: Awaited<ReturnType<MeetingAiPipelineService['runWhisperx']>>;
    diarize: Awaited<ReturnType<MeetingAiPipelineService['runDiarize']>>;
    storedAudioArtifacts: object | undefined;
  }> {
    let storedAudioArtifacts: object | undefined;

    const parallelStart = Date.now();
    stageEvents.push({ stage: 'whisperx_pipeline', started_at_ms: parallelStart });
    stageEvents.push({ stage: 'diarize_mfcc', started_at_ms: parallelStart });
    this.meetingProgress.emit(meetingId, {
      step: 'who_speaks',
      message:
        'Nous analysons les locuteurs et transcrivons chaque intervention (pipeline WhisperX)…',
    });
    const parallelWxDiarize =
      (process.env.PARALLEL_WHISPERX_DIARIZE ?? '').trim().toLowerCase() === 'true';
    const useCelery =
      (process.env.MEETING_PIPELINE_USE_CELERY ?? 'true').trim().toLowerCase() !== 'false';
    const runWhisperx = () =>
      this.aiPipeline.runWhisperx(meetingId, wavBuffer, filename, whisperxLanguage, expectedSpeakers);
    const runDiarize = () =>
      this.aiPipeline.runDiarize(meetingId, wavBuffer, filename, expectedSpeakers, !parallelWxDiarize);

    let whisperx: Awaited<ReturnType<typeof runWhisperx>>;
    let diarize: Awaited<ReturnType<typeof runDiarize>>;
    if (useCelery && audioPath) {
      const job = await this.aiService.submitMeetingPipelineJob({
        meeting_id: meetingId,
        audio_path: audioPath,
        filename,
        language: whisperxLanguage,
        expected_speakers: expectedSpeakers,
        storage_dir: resolve(MEETING_STORAGE_DIR),
        run_artifacts: true,
      });
      if (!job?.ok || !job.job_id) {
        throw new Error(job?.error || 'Impossible de soumettre le job Celery du pipeline IA');
      }
      body.ai_job_id = job.job_id;
      this.meetingProgress.emit(meetingId, {
        step: 'queued',
        message: `Job IA soumis au worker (${job.job_id}).`,
      });
      const jobResult = await this.waitForPipelineJob(meetingId, job.job_id);
      whisperx = (jobResult.result?.whisperx ?? null) as Awaited<ReturnType<typeof runWhisperx>>;
      diarize = (jobResult.result?.diarize ?? null) as Awaited<ReturnType<typeof runDiarize>>;
      if (jobResult.result?.audio_artifacts?.ok && jobResult.result.audio_artifacts.manifest) {
        storedAudioArtifacts = jobResult.result.audio_artifacts.manifest as object;
      }
      if (jobResult.result?.metrics) {
        body.celery_metrics = jobResult.result.metrics;
      }
    } else if (parallelWxDiarize) {
      [whisperx, diarize] = await Promise.all([runWhisperx(), runDiarize()]);
    } else {
      this.meetingProgress.emit(meetingId, {
        step: 'whisperx',
        message:
          'Transcription WhisperX en cours (5 à 15 min selon la durée de l’audio, ne fermez pas l’application)…',
      });
      whisperx = await runWhisperx();
      this.meetingProgress.emit(meetingId, {
        step: 'diarize',
        message: whisperx?.ok
          ? 'Transcription terminée. Analyse des voix et rapprochement des profils…'
          : 'WhisperX incomplet — tentative d’analyse des voix en secours…',
      });
      diarize = await runDiarize();
    }
    if (whisperx && (whisperx as { preprocess_meta?: unknown }).preprocess_meta) {
      body.preprocess_meta = (whisperx as { preprocess_meta?: unknown }).preprocess_meta;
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

    return { whisperx, diarize, storedAudioArtifacts };
  }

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
    ownerUserId?: string | null,
    audioPath?: string,
  ): Promise<{ storedAudioArtifacts: object | undefined }> {
    const { whisperx, diarize, storedAudioArtifacts: initialArtifacts } =
      await this.runTranscribeAndDiarize(
        meetingId,
        wavBuffer,
        filename,
        whisperxLanguage,
        expectedSpeakers,
        body,
        timingsMs,
        stageEvents,
        audioPath,
      );
    let storedAudioArtifacts = initialArtifacts;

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

    const enriched = await enrichSpeakersAfterDiarization(this.prisma, diarizeLike, ownerUserId);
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

    if (whisperx?.ok && derivedDiarizationSegments.length > 0 && !storedAudioArtifacts) {
      stageEvents.push({ stage: 'audio_artifacts_phase1', started_at_ms: Date.now() });
      const artStart = Date.now();
      const { manifest } = await this.exportAudioArtifactsPhase1(
        meetingId,
        wavBuffer,
        filename,
        {
          ok: true,
          diarization_segments: derivedDiarizationSegments,
        },
      );
      timingsMs.audio_artifacts_phase1 = elapsedMs(artStart);
      const artEv = stageEvents[stageEvents.length - 1];
      artEv.ended_at_ms = Date.now();
      artEv.ok = manifest != null;
      if (manifest) {
        storedAudioArtifacts = manifest as object;
        body.audioArtifacts = storedAudioArtifacts;
      }
    }

    await this.summarizeAndStructure(
      meetingId,
      whisperx,
      whisperxLanguage,
      meetingDate,
      body,
      timingsMs,
      stageEvents,
      nameMap,
      identityBySpeaker,
    );

    return { storedAudioArtifacts };
  }

  /** Build transcript from WhisperX segments then run summarize + structured AI calls. */
  private async summarizeAndStructure(
    meetingId: string,
    whisperx: Awaited<ReturnType<MeetingAiPipelineService['runWhisperx']>>,
    whisperxLanguage: string | undefined,
    meetingDate: string,
    body: Record<string, unknown>,
    timingsMs: Record<string, number>,
    stageEvents: Array<{
      stage: string;
      started_at_ms: number;
      ended_at_ms?: number;
      ok?: boolean;
      error?: string;
    }>,
    nameMap: Record<string, string>,
    identityBySpeaker: Record<
      string,
      { identity_confidence: number | null; identity_mode: 'auto_assign' | 'suggest' | 'needs_review' }
    >,
  ): Promise<void> {
    stageEvents.push({ stage: 'transcribe', started_at_ms: Date.now() });
    this.meetingProgress.emit(meetingId, {
      step: 'transcribe',
      message: 'Nous finalisons le texte et les points clés…',
    });
    const transcribeEv = stageEvents[stageEvents.length - 1];

    if (!whisperx?.ok) {
      body.transcript_error = whisperx?.error ?? 'Échec pipeline WhisperX côté service IA';
      body.ai_error = body.transcript_error;
      transcribeEv.ended_at_ms = Date.now();
      transcribeEv.ok = false;
      return;
    }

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

    if (transcriptText.length === 0) {
      body.transcript_error =
        'Transcription vide : aucun texte exploitable dans les segments du pipeline WhisperX.';
      body.ai_error = body.transcript_error;
      transcribeEv.ended_at_ms = Date.now();
      transcribeEv.ok = false;
      return;
    }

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
    const summarize = await this.aiPipeline.runSummarize(transcriptText, structuredLang);
    if (sumEv) {
      sumEv.ended_at_ms = Date.now();
      sumEv.ok = !!summarize?.ok;
    }
    this.meetingProgress.emit(meetingId, {
      step: 'highlights',
      message: 'Nous repérons les points importants, les actions à suivre et les décisions…',
    });
    const structured = await this.aiPipeline.runStructured(meetingId, transcriptText, structuredLang);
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
      { context: summaryBody.context, key_points: summaryBody.key_points },
      summaryBody.modelUsed,
    );

    if (structured?.ok) {
      body.structured = {
        key_points: structured.key_points ?? [],
        actions: structured.actions ?? [],
        decisions: structured.decisions ?? [],
        ...(body.capture_metadata ? { capture_metadata: body.capture_metadata as object } : {}),
        ...(body.preprocess_meta ? { preprocess_meta: body.preprocess_meta as object } : {}),
      };
    }

    transcribeEv.ended_at_ms = Date.now();
    transcribeEv.ok = true;
  }

  /**
   * Pipeline complet: conversion WAV, WhisperX + MFCC diarize (parallèle),
   * structured, upsert Prisma, réponse client.
   */
  async ingestFromUpload(p: MeetingIngestUploadParams): Promise<Record<string, unknown>> {
    const {
      file,
      preparedAudio,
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
      captureMetadata,
    } = p;
    const requestStartMs = Date.now();
    const timingsMs: Record<string, number> = {};
    let storedAudioArtifacts: object | undefined;
    try {
      await this.markMeetingStatus(clientMeetingId, 'queued');
      await this.acquireIngestSlot(clientMeetingId);

      let filename: string;
      let filePath: string;
      let wavBuffer: Buffer;
      if (preparedAudio) {
        // Controller already converted + persisted the WAV before creating the DB row.
        filename = preparedAudio.filename;
        filePath = preparedAudio.filePath;
        wavBuffer = preparedAudio.wavBuffer;
      } else {
        ensureMeetingStorageDir();
        const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        filename = `meeting-${unique}.wav`;
        filePath = resolve(MEETING_STORAGE_DIR, filename);
        wavBuffer = await convertAnyAudioToWav(file.buffer);
        await writeFile(filePath, wavBuffer);
      }
      const fallbackUnique = filename.replace(/^meeting-/, '').replace(/\.wav$/, '');

      const meetingId = (clientMeetingId ?? '').trim() || `meeting-${fallbackUnique}`;
      this.logStructured('log', 'meeting_received', meetingId, {
        file: filename,
        received_format: (actualFormat || format || file.mimetype || '').toLowerCase(),
        audio_bytes: file.buffer.length,
        stored_audio_bytes: wavBuffer.length,
        capture_metadata: captureMetadata ?? null,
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
      if (captureMetadata) {
        body.capture_metadata = captureMetadata;
      }

      const extLower = '.wav';
      const aiSupportedExt = ['.wav', '.webm', '.mp3', '.ogg', '.m4a', '.flac', '.mp4'];
      if (this.aiPipeline.isAvailable() && aiSupportedExt.includes(extLower)) {
        const aiHealthy = await this.aiPipeline.checkHealth();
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
          effectiveUserId,
          filePath,
        );
        storedAudioArtifacts = up.storedAudioArtifacts;
        if (storedAudioArtifacts !== undefined) {
          body.audioArtifacts = storedAudioArtifacts;
        }
        body.ai_status = this.deriveIngestAiStatus(body);
      } else {
        body.ai_called = false;
        body.ai_skip_reason = !this.aiPipeline.isAvailable()
          ? 'AI_SERVICE_URL not set'
          : 'format .wav not supported for AI (use wav, webm, mp3, ogg, m4a)';
        body.ai_status = this.deriveIngestAiStatus(body);
      }

      stageEvents.push({ stage: 'db_save', started_at_ms: Date.now() });
      this.meetingProgress.emit(meetingId, {
        step: 'saving',
        message: 'Nous enregistrons la réunion et le compte-rendu dans votre espace…',
      });
      try {
        const finalAiStatus = await this.persistence.persistIngestResult({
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
        });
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
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        const err = (e ?? {}) as { code?: string; meta?: Record<string, unknown>; stack?: string };
        const code = err.code ?? '';
        const meta = err.meta ?? {};
        this.pipelineLogger.error(
          `[DB] Sauvegarde échouée pour ${meetingId} — ${code} ${msg}`,
          err.stack,
        );
        body.db_error = `${code} ${msg} ${JSON.stringify(meta)}`;
        body.ai_error = body.db_error;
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
        await this.markMeetingStatus(meetingId, 'error', this.deriveFailureReason(body));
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

    const filePath = resolve(MEETING_STORAGE_DIR, basename(meeting.file.replace(/\\/g, '/')));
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
        meeting.userId,
        filePath,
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
          data: { aiCalled: true, aiStatus: 'error', aiError: msg.slice(0, 4000) } satisfies Prisma.MeetingUpdateInput,
        })
        .catch(() => undefined);
      this.meetingProgress.emit(meetingId, {
        step: 'error',
        message: `Le retraitement a échoué : ${msg}`,
        done: true,
      });
    } finally {
      this.finishReprocessRun(meetingId, runId);
    }
  }
}
