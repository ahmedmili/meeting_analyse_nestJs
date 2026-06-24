import { Injectable, Logger } from '@nestjs/common';
import path from 'path';
import { Agent, fetch as undiciFetch } from 'undici';
import { describeErrorChain } from '../meeting/shared';

/** Build an Error that preserves the original cause (ES2021 lib's Error type omits the options arg, so set it manually). */
function wrapAiError(stage: string, message: string, cause: unknown): Error {
  const err = new Error(`[AI ${stage}] ${message}`);
  (err as { cause?: unknown }).cause = cause;
  return err;
}

const AI_SERVICE_URL = process.env.AI_SERVICE_URL ?? '';

export interface DiarizeSegment {
  start_s: number;
  end_s: number;
  speaker: string;
}

/** Où le rapprochement avec un profil enregistré a été fait. */
export type SpeakerProfileMatchSource = 'python' | 'nest';

/**
 * Pipeline Python ayant produit l’empreinte / la diarisation :
 * - ai_pyannote : modèle neuronal pyannote
 * - python_mfcc : MFCC + clustering (scikit-learn)
 * - ai_whisperx_pipeline : pipeline WhisperX stable (notebook)
 * - fallback_single : repli un seul locuteur
 */
export type SpeakerVoiceEmbeddingPipeline =
  | 'ai_pyannote'
  | 'python_mfcc'
  | 'ai_whisperx_pipeline'
  | 'fallback_single';

export interface SpeakerInfo {
  name: string | null;
  profile_id: string | null;
  confidence: number | null;
  embedding: number[];
  identity_mode?: 'auto_assign' | 'suggest' | 'needs_review' | 'user_confirmed' | null;
  /** Service Python (fichier JSON ou PostgreSQL côté Python) */
  profile_match_source?: SpeakerProfileMatchSource | null;
  voice_embedding_pipeline?: SpeakerVoiceEmbeddingPipeline | null;
  mapped_mfcc_speaker?: string | null;
  mapping_overlap_s?: number | null;
}

export interface DiarizeResponse {
  ok: boolean;
  diarization_segments?: DiarizeSegment[];
  speaker_info?: Record<string, SpeakerInfo>;
  overlap?: {
    overlap_ratio: number;
    needs_overlap_branch: boolean;
    overlap_duration_s: number;
    total_speech_s: number;
  };
  overlap_strategy?: 'none' | 'detected_only' | 'separation_requested_metadata_only';
  error?: string;
}

/** Réponse POST /api/whisperx_pipeline (transcription + alignement + diarization stable). */
export interface WhisperxPipelineSegment {
  speaker: string;
  start: number;
  end: number;
  text: string;
}

export interface WhisperxPipelineResponse {
  ok: boolean;
  error?: string;
  language?: string;
  segments?: WhisperxPipelineSegment[];
  raw_segments?: WhisperxPipelineSegment[];
  speaker_info?: Record<string, SpeakerInfo>;
  metrics?: {
    elapsed_s?: number;
    num_segments_raw?: number;
    num_segments_merged?: number;
  };
  preprocess_meta?: Record<string, unknown>;
}

export interface AudioArtifactsExportResponse {
  ok: boolean;
  manifest?: Record<string, unknown>;
  error?: string;
}

export interface MeetingPipelineJobSubmitResponse {
  ok: boolean;
  job_id?: string;
  state?: string;
  message?: string;
  error?: string;
}

export interface MeetingPipelineJobStatusResponse {
  ok: boolean;
  job_id: string;
  state: 'PENDING' | 'STARTED' | 'PROGRESS' | 'SUCCESS' | 'FAILURE' | 'REVOKED' | string;
  step?: string | null;
  message?: string | null;
  progress_pct?: number | null;
  speaker_count?: number | null;
  progress?: Record<string, unknown>;
  result?: {
    ok?: boolean;
    whisperx?: WhisperxPipelineResponse | null;
    diarize?: DiarizeResponse | null;
    audio_artifacts?: AudioArtifactsExportResponse | null;
    metrics?: Record<string, unknown>;
    error?: string;
  };
  error?: string;
}

export interface RegisterSpeakerResponse {
  ok: boolean;
  profile_id?: string;
  name?: string;
  error?: string;
}

export interface EnrollSpeakerResponse {
  ok: boolean;
  profile_id?: string;
  name?: string;
  source_speaker?: string;
  dominant_duration_s?: number;
  dominant_ratio?: number;
  speech_total_s?: number;
  speakers_detected?: number;
  segments_detected?: number;
  error?: string;
}

export interface EnrollSpeakerPreviewResponse {
  ok: boolean;
  can_enroll?: boolean;
  errors?: string[];
  source_speaker?: string | null;
  dominant_duration_s?: number;
  dominant_ratio?: number;
  speech_total_s?: number;
  embedding_norm?: number;
  speakers_detected?: number;
  segments_detected?: number;
  error?: string;
}

export interface StructuredResponse {
  ok: boolean;
  key_points?: string[];
  actions?: string[];
  decisions?: string[];
  error?: string;
}

export interface SummarizeResponse {
  ok: boolean;
  model_used?: string;
  context?: string;
  key_points?: string[];
  error?: string;
}

export interface MeetingChatResponse {
  ok: boolean;
  reply?: string;
  model_used?: string;
  sources?: { id: string; score?: number; preview: string }[];
  retrieval_used?: boolean;
  error?: string;
}

type AiStage =
  | 'health'
  | 'job_status'
  | 'diarize'
  | 'whisperx_pipeline'
  | 'structured'
  | 'summarize'
  | 'meeting_chat'
  | 'speaker'
  | 'artifacts';

function isTransientAiTransportError(message: string): boolean {
  const m = message.toLowerCase();
  return (
    m.includes('und_err_socket') ||
    m.includes('other side closed') ||
    m.includes('econnreset') ||
    m.includes('econnrefused') ||
    m.includes('fetch failed') ||
    m.includes('socket hang up') ||
    m.includes('terminated')
  );
}

@Injectable()
export class AiService {
  private static readonly HTTP_RETRIES = Number.parseInt(process.env.AI_HTTP_RETRIES ?? '2', 10) || 2;
  private static readonly HTTP_BACKOFF_BASE_MS = Number.parseInt(process.env.AI_HTTP_BACKOFF_MS ?? '500', 10) || 500;
  private readonly logger = new Logger(AiService.name);

  private get baseUrl(): string {
    return AI_SERVICE_URL.replace(/\/$/, '');
  }

  async submitMeetingPipelineJob(payload: {
    meeting_id: string;
    audio_path: string;
    filename: string;
    language?: string;
    expected_speakers?: number;
    storage_dir?: string;
    run_artifacts?: boolean;
  }): Promise<MeetingPipelineJobSubmitResponse | null> {
    if (!this.baseUrl) return null;
    try {
      return await this._requestJson<MeetingPipelineJobSubmitResponse>(
        `${this.baseUrl}/api/jobs/meeting-pipeline`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        },
        'whisperx_pipeline',
        0,
        Number.parseInt(process.env.AI_TIMEOUT_JOB_SUBMIT_MS ?? '15000', 10) || 15000,
      );
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      this.logger.warn('[AI] submitMeetingPipelineJob exception:', err);
      return { ok: false, error: err };
    }
  }

  /** Poll léger (?lite=1) — sans le payload whisperx/diarize (évite UND_ERR_SOCKET au SUCCESS). */
  async getMeetingPipelineJobStatus(jobId: string): Promise<MeetingPipelineJobStatusResponse | null> {
    if (!this.baseUrl || !jobId) return null;
    try {
      return await this._requestJson<MeetingPipelineJobStatusResponse>(
        `${this.baseUrl}/api/jobs/${encodeURIComponent(jobId)}?lite=1`,
        { method: 'GET' },
        'job_status',
        2,
        Number.parseInt(process.env.AI_TIMEOUT_JOB_STATUS_MS ?? '60000', 10) || 60000,
      );
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      if (isTransientAiTransportError(err)) {
        this.logger.warn('[AI] getMeetingPipelineJobStatus transient transport error:', err);
        return null;
      }
      this.logger.warn('[AI] getMeetingPipelineJobStatus exception:', err);
      return { ok: false, job_id: jobId, state: 'FAILURE', error: err };
    }
  }

  /** Récupère le résultat complet une fois le job en SUCCESS (appel unique, timeout long). */
  async getMeetingPipelineJobResult(jobId: string): Promise<MeetingPipelineJobStatusResponse | null> {
    if (!this.baseUrl || !jobId) return null;
    try {
      return await this._requestJson<MeetingPipelineJobStatusResponse>(
        `${this.baseUrl}/api/jobs/${encodeURIComponent(jobId)}`,
        { method: 'GET' },
        'job_status',
        1,
        Number.parseInt(process.env.AI_TIMEOUT_JOB_RESULT_MS ?? '120000', 10) || 120000,
      );
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      if (isTransientAiTransportError(err)) {
        this.logger.warn('[AI] getMeetingPipelineJobResult transient transport error:', err);
        return null;
      }
      this.logger.warn('[AI] getMeetingPipelineJobResult exception:', err);
      return { ok: false, job_id: jobId, state: 'FAILURE', error: err };
    }
  }

  isAvailable(): boolean {
    return !!this.baseUrl;
  }

  /** GET /health — vérifie que le service Python répond avant un ingest long. */
  async checkHealth(): Promise<boolean> {
    if (!this.baseUrl) return false;
    const url = `${this.baseUrl}/health`;
    try {
      const res = await this._requestJson<{ status?: string }>(
        url,
        { method: 'GET' },
        'health',
        0,
      );
      return res?.status === 'ok';
    } catch (e) {
      this.logger.warn('[AI] health check failed:', e instanceof Error ? e.message : e);
      return false;
    }
  }

  private _resolveTimeoutMs(stage: AiStage, overrideMs?: number): number {
    if (Number.isFinite(overrideMs) && (overrideMs as number) > 0) {
      return Math.round(overrideMs as number);
    }
    const byStage: Record<AiStage, number> = {
      health: Number.parseInt(process.env.AI_TIMEOUT_HEALTH_MS ?? '4000', 10) || 4000,
      job_status: Number.parseInt(process.env.AI_TIMEOUT_JOB_STATUS_MS ?? '60000', 10) || 60000,
      diarize: Number.parseInt(process.env.AI_TIMEOUT_DIARIZE_MS ?? '240000', 10) || 240000,
      whisperx_pipeline:
        Number.parseInt(process.env.AI_TIMEOUT_WHISPERX_PIPELINE_MS ?? '1200000', 10) || 1200000,
      structured: Number.parseInt(process.env.AI_TIMEOUT_STRUCTURED_MS ?? '120000', 10) || 120000,
      summarize: Number.parseInt(process.env.AI_TIMEOUT_SUMMARIZE_MS ?? '120000', 10) || 120000,
      meeting_chat: Number.parseInt(process.env.AI_TIMEOUT_MEETING_CHAT_MS ?? '90000', 10) || 90000,
      speaker: Number.parseInt(process.env.AI_TIMEOUT_SPEAKER_MS ?? '45000', 10) || 45000,
      artifacts: Number.parseInt(process.env.AI_TIMEOUT_ARTIFACTS_MS ?? '1200000', 10) || 1200000,
    };
    return byStage[stage];
  }

  private _estimateWavDurationSeconds(buffer: Buffer): number | null {
    if (buffer.length < 44) return null;
    if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
      return null;
    }

    let offset = 12;
    let byteRate = 0;
    let dataSize = 0;
    while (offset + 8 <= buffer.length) {
      const chunkId = buffer.toString('ascii', offset, offset + 4);
      const chunkSize = buffer.readUInt32LE(offset + 4);
      const chunkDataStart = offset + 8;

      if (chunkId === 'fmt ' && chunkSize >= 16 && chunkDataStart + 16 <= buffer.length) {
        byteRate = buffer.readUInt32LE(chunkDataStart + 8);
      } else if (chunkId === 'data') {
        dataSize = chunkSize;
        break;
      }

      if (chunkDataStart + chunkSize > buffer.length) break;
      offset = chunkDataStart + chunkSize + (chunkSize % 2);
    }

    if (!byteRate || !dataSize) return null;
    const duration = dataSize / byteRate;
    return Number.isFinite(duration) && duration > 0 ? duration : null;
  }

  private _resolveWhisperxTimeoutMs(buffer: Buffer): number {
    const baseMs = this._resolveTimeoutMs('whisperx_pipeline');
    const durationS = this._estimateWavDurationSeconds(buffer);
    if (!durationS) return baseMs;

    const realtimeFactor =
      Number.parseFloat(process.env.AI_TIMEOUT_WHISPERX_REALTIME_FACTOR ?? '30') || 30;
    const overheadMs =
      Number.parseInt(process.env.AI_TIMEOUT_WHISPERX_OVERHEAD_MS ?? '900000', 10) || 900000;
    const maxMs =
      Number.parseInt(process.env.AI_TIMEOUT_WHISPERX_MAX_MS ?? '86400000', 10) || 86400000;
    const estimatedMs = Math.ceil(durationS * realtimeFactor * 1000 + overheadMs);
    return Math.min(Math.max(baseMs, estimatedMs), maxMs);
  }

  /** Node fetch (undici) defaults bodyTimeout to 300s — too short for WhisperX on CPU. */
  private _resolveHttpRetries(stage: AiStage): number {
    const longStages: AiStage[] = ['whisperx_pipeline', 'artifacts'];
    if (longStages.includes(stage)) {
      const raw = process.env.AI_HTTP_RETRIES_LONG ?? process.env.AI_HTTP_RETRIES_WHISPERX ?? '0';
      const parsed = Number.parseInt(raw, 10);
      return Number.isFinite(parsed) ? Math.max(0, parsed) : 0;
    }
    return AiService.HTTP_RETRIES;
  }

  private async _fetchWithStageTimeout(
    url: string,
    init: RequestInit,
    timeoutMs: number,
  ): Promise<Response> {
    const dispatcher = new Agent({
      connect: { timeout: Math.min(60_000, timeoutMs) },
      headersTimeout: timeoutMs,
      bodyTimeout: timeoutMs,
    });
    try {
      return (await undiciFetch(url, {
        ...(init as Record<string, unknown>),
        dispatcher,
      } as Parameters<typeof undiciFetch>[1])) as unknown as Response;
    } finally {
      await dispatcher.close();
    }
  }

  private async _sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async _requestJson<T>(
    url: string,
    init: RequestInit,
    stage: AiStage,
    retries?: number,
    timeoutOverrideMs?: number,
  ): Promise<T> {
    let lastError: unknown;
    const timeoutMs = this._resolveTimeoutMs(stage, timeoutOverrideMs);
    const maxRetries = retries ?? this._resolveHttpRetries(stage);
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(`timeout:${stage}:${timeoutMs}ms`), timeoutMs);
      try {
        const res = await this._fetchWithStageTimeout(
          url,
          { ...init, signal: controller.signal },
          timeoutMs,
        );
        if (!res.ok) {
          const text = await res.text();
          throw new Error(`[AI ${stage}] HTTP ${res.status} ${text || res.statusText}`);
        }
        return (await res.json()) as T;
      } catch (error) {
        lastError = error;
        const msg = describeErrorChain(error);
        const isTimeout =
          msg.includes('timeout') || msg.includes('aborted') || msg.includes('AbortError');
        if (attempt < maxRetries && !isTimeout) {
          const jitter = Math.floor(Math.random() * 150);
          const backoffMs = AiService.HTTP_BACKOFF_BASE_MS * Math.pow(2, attempt) + jitter;
          this.logger.warn(`[AI] retry ${stage} attempt=${attempt + 1}/${maxRetries} backoff=${backoffMs}ms — ${msg}`);
          await this._sleep(backoffMs);
        } else if (attempt < maxRetries && isTimeout) {
          this.logger.warn(`[AI] skip retry ${stage} after timeout (${timeoutMs}ms) — ${msg}`);
          throw wrapAiError(stage, msg, error);
        }
      } finally {
        clearTimeout(timeout);
      }
    }
    const finalMsg = describeErrorChain(lastError);
    throw wrapAiError(stage, finalMsg, lastError);
  }

  /** Extensions audio pour lesquelles le service Python peut transcrire / diariser. */
  private static readonly AI_SUPPORTED_EXT = ['.wav', '.webm', '.mp3', '.ogg', '.m4a', '.flac', '.mp4'];

  static isAudioSupportedForAi(filename: string): boolean {
    const ext = path.extname(filename).toLowerCase();
    return this.AI_SUPPORTED_EXT.includes(ext);
  }

  private _mimeFromExt(ext: string): string {
    const e = ext.toLowerCase();
    if (e === '.wav') return 'audio/wav';
    if (e === '.webm') return 'audio/webm';
    if (e === '.mp3') return 'audio/mpeg';
    if (e === '.ogg') return 'audio/ogg';
    if (e === '.m4a' || e === '.mp4') return 'audio/mp4';
    if (e === '.flac') return 'audio/flac';
    return 'application/octet-stream';
  }

  private _buildAudioForm(buffer: Buffer, filename: string): FormData {
    const form = new FormData();
    const mime = this._mimeFromExt(path.extname(filename));
    form.append('audio', new Blob([new Uint8Array(buffer)], { type: mime }), filename);
    return form;
  }

  /**
   * Pipeline WhisperX stable du notebook (POST /api/whisperx_pipeline) :
   * ASR + alignement + diarization pyannote + reconstruction word-level.
   */
  async runWhisperxPipeline(
    buffer: Buffer,
    filename: string,
    lang?: string,
    opts?: { minSpeakers?: number; maxSpeakers?: number },
  ): Promise<WhisperxPipelineResponse | null> {
    if (!this.baseUrl) return null;
    if (!AiService.isAudioSupportedForAi(filename)) return null;
    const url = `${this.baseUrl}/api/whisperx_pipeline`;
    this.logger.log('[AI] Appel Python whisperx_pipeline:', url, 'fichier:', filename);
    try {
      const form = this._buildAudioForm(buffer, filename);
      form.append('already_preprocessed', 'false');
      if (lang && ['fr', 'en', 'ar'].includes(lang)) form.append('language', lang);
      if (Number.isFinite(opts?.minSpeakers) && (opts!.minSpeakers as number) >= 1) {
        form.append('min_speakers', String(opts!.minSpeakers));
      }
      if (Number.isFinite(opts?.maxSpeakers) && (opts!.maxSpeakers as number) >= 1) {
        form.append('max_speakers', String(opts!.maxSpeakers));
      }
      const timeoutMs = this._resolveWhisperxTimeoutMs(buffer);
      this.logger.log(
        '[AI] WhisperX timeout budget:',
        `${Math.round(timeoutMs / 60000)}min`,
        'fichier:',
        filename,
      );
      const json = await this._requestJson<WhisperxPipelineResponse>(
        url,
        { method: 'POST', body: form },
        'whisperx_pipeline',
        undefined,
        timeoutMs,
      );
      if (json.ok) {
        this.logger.log(
          '[AI] Python whisperx_pipeline OK – language:',
          json.language,
          'segments:',
          json.segments?.length ?? 0,
        );
      }
      return json;
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      const code = e instanceof Error && (e as NodeJS.ErrnoException).code;
      this.logger.warn('[AI] Python whisperx_pipeline exception:', err, code ?? '');
      return { ok: false, error: code ? `${err} (${code})` : err };
    }
  }

  /**
   * Diarisation MFCC Python (POST /api/diarize). Utilisée parallèlement au pipeline WhisperX
   * pour récupérer les embeddings nécessaires au matching profils Prisma.
   */
  async runDiarize(
    buffer: Buffer,
    filename: string,
    expectedSpeakers?: number,
    alreadyPreprocessed = false,
  ): Promise<DiarizeResponse | null> {
    if (!this.baseUrl) return null;
    if (!AiService.isAudioSupportedForAi(filename)) return null;
    const url = `${this.baseUrl}/api/diarize`;
    this.logger.log('[AI] Appel Python Diarize:', url, 'fichier:', filename);
    try {
      const form = this._buildAudioForm(buffer, filename);
      form.append('already_preprocessed', alreadyPreprocessed ? 'true' : 'false');
      if (Number.isFinite(expectedSpeakers) && (expectedSpeakers as number) >= 2) {
        form.append('expected_speakers', String(Math.min(8, Number(expectedSpeakers))));
      }
      const json = await this._requestJson<DiarizeResponse>(
        url,
        { method: 'POST', body: form },
        'diarize',
      );
      if (json.ok) {
        this.logger.log('[AI] Python Diarize OK – segments:', json.diarization_segments?.length ?? 0);
      }
      return json;
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      this.logger.warn('[AI] Python Diarize exception:', err);
      return { ok: false, error: err };
    }
  }

  /**
   * Phase 1 audio artifacts: per-speaker clips and manifest on disk.
   * POST /api/audio-artifacts/export
   */
  async runExportAudioArtifacts(params: {
    wavBuffer: Buffer;
    filename: string;
    meetingId: string;
    storageDirAbs: string;
    fullWavBasename: string;
    diarizationSegments: unknown[];
    runPhase1: boolean;
  }): Promise<AudioArtifactsExportResponse | null> {
    if (!this.baseUrl) return null;
    const url = `${this.baseUrl}/api/audio-artifacts/export`;
    try {
      const form = this._buildAudioForm(params.wavBuffer, params.filename);
      form.append('meeting_id', params.meetingId);
      form.append('storage_dir', params.storageDirAbs);
      form.append('full_wav_basename', params.fullWavBasename);
      form.append('diarization_segments_json', JSON.stringify(params.diarizationSegments));
      form.append('run_phase1', params.runPhase1 ? 'true' : 'false');
      return await this._requestJson<AudioArtifactsExportResponse>(
        url,
        { method: 'POST', body: form },
        'artifacts',
      );
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      this.logger.warn('[AI] export audio artifacts exception:', err);
      return { ok: false, error: err };
    }
  }

  /**
   * Appelle l'extraction structurée Python (POST /structured) : points clés, actions, décisions.
   */
  async runStructured(transcript: string, lang: string = 'fr'): Promise<StructuredResponse | null> {
    if (!this.baseUrl || !transcript?.trim()) return null;
    const url = `${this.baseUrl}/structured`;
    this.logger.log('[AI] Appel Python Structured:', url);
    try {
      const json = await this._requestJson<StructuredResponse>(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transcript: transcript.trim(), lang: lang || 'fr' }),
        },
        'structured',
        0,
      );
      if (json.ok) {
        this.logger.log(
          '[AI] Python Structured OK –',
          json.key_points?.length ?? 0, 'points,',
          json.actions?.length ?? 0, 'actions,',
          json.decisions?.length ?? 0, 'décisions',
        );
      }
      return json;
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      this.logger.warn('[AI] Python Structured exception:', err);
      return { ok: false, error: err };
    }
  }

  /**
   * Synthèse du transcript : POST /summarize (Ollama → Flan-T5 → TF-IDF côté Python).
   */
  async runSummarize(transcript: string, lang: string = 'fr'): Promise<SummarizeResponse | null> {
    if (!this.baseUrl || !transcript?.trim()) return null;
    const url = `${this.baseUrl}/summarize`;
    this.logger.log('[AI] Appel Python Summarize:', url);
    try {
      const json = await this._requestJson<SummarizeResponse>(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transcript: transcript.trim(), lang: lang || 'fr' }),
        },
        'summarize',
        0,
      );
      if (json.ok) {
        this.logger.log(
          '[AI] Python Summarize OK – model:',
          json.model_used ?? '?',
          ',',
          json.key_points?.length ?? 0,
          'points',
        );
      }
      return json;
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      this.logger.warn('[AI] Python Summarize exception:', err);
      return { ok: false, error: err };
    }
  }

  /**
   * Q/R sur une réunion : POST /meeting_chat (contexte + extrait transcript côté Nest).
   */
  async runMeetingChat(payload: {
    message: string;
    meeting_context: string;
    transcript_excerpt: string;
    lang: string;
    history?: { role: 'user' | 'assistant'; content: string }[];
  }): Promise<MeetingChatResponse | null> {
    if (!this.baseUrl) return null;
    const url = `${this.baseUrl}/meeting_chat`;
    try {
      return await this._requestJson<MeetingChatResponse>(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            message: payload.message.trim(),
            meeting_context: payload.meeting_context,
            transcript_excerpt: payload.transcript_excerpt,
            lang: payload.lang || 'fr',
            ...(payload.history?.length ? { history: payload.history } : {}),
          }),
        },
        'meeting_chat',
        0,
      );
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      this.logger.warn('[AI] Python meeting_chat exception:', err);
      return { ok: false, error: err };
    }
  }

  /** Enregistre un profil vocal (nom + embedding MFCC). */
  async registerSpeaker(
    name: string,
    embedding: number[],
    profileId?: string,
  ): Promise<RegisterSpeakerResponse | null> {
    if (!this.baseUrl) return null;
    try {
      const body: Record<string, unknown> = { name, embedding };
      if (profileId) body['profile_id'] = profileId;
      return await this._requestJson<RegisterSpeakerResponse>(
        `${this.baseUrl}/api/speakers`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        'speaker',
      );
    } catch (e) {
      this.logger.warn('[AI] registerSpeaker exception:', e instanceof Error ? e.message : String(e));
      return null;
    }
  }

  /** Prévisualise un enrollment locuteur (sans sauvegarde) depuis un audio de référence. */
  async previewEnrollSpeaker(
    buffer: Buffer,
    filename: string,
  ): Promise<EnrollSpeakerPreviewResponse | null> {
    if (!this.baseUrl) return null;
    if (!AiService.isAudioSupportedForAi(filename)) return null;
    try {
      const form = this._buildAudioForm(buffer, filename);
      return await this._requestJson<EnrollSpeakerPreviewResponse>(
        `${this.baseUrl}/api/speakers/enroll/preview`,
        {
          method: 'POST',
          body: form,
        },
        'speaker',
      );
    } catch (e) {
      this.logger.warn('[AI] previewEnrollSpeaker exception:', e instanceof Error ? e.message : String(e));
      return null;
    }
  }

  /** Enrole un locuteur depuis un audio de référence. */
  async enrollSpeaker(
    name: string,
    buffer: Buffer,
    filename: string,
  ): Promise<EnrollSpeakerResponse | null> {
    if (!this.baseUrl) return null;
    if (!AiService.isAudioSupportedForAi(filename)) return null;
    try {
      const form = this._buildAudioForm(buffer, filename);
      form.append('name', name);
      return await this._requestJson<EnrollSpeakerResponse>(
        `${this.baseUrl}/api/speakers/enroll`,
        {
          method: 'POST',
          body: form,
        },
        'speaker',
      );
    } catch (e) {
      this.logger.warn('[AI] enrollSpeaker exception:', e instanceof Error ? e.message : String(e));
      return null;
    }
  }
}
