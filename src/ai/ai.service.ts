import { Injectable } from '@nestjs/common';
import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import path from 'path';

const AI_SERVICE_URL = process.env.AI_SERVICE_URL ?? '';

export interface VadSegment {
  start_s: number;
  end_s: number;
  label: string;
}

export interface VadResponse {
  ok: boolean;
  vad_segments?: VadSegment[];
  error?: string;
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

export interface TranscribeResponse {
  ok: boolean;
  full_text?: string;
  segments?: TranscriptSegment[];
  detected_language?: string;
  processing_time_seconds?: number;
  chunking?: {
    enabled: boolean;
    strategy?: string;
    chunks_used?: number;
  };
  error?: string;
}

export interface SummarizeResponse {
  ok: boolean;
  context?: string;
  key_points?: string[];
  model_used?: string;
  error?: string;
}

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
 * - fallback_single : repli un seul locuteur
 */
export type SpeakerVoiceEmbeddingPipeline = 'ai_pyannote' | 'python_mfcc' | 'fallback_single';

export interface SpeakerInfo {
  name: string | null;
  profile_id: string | null;
  confidence: number | null;
  embedding: number[];
  identity_mode?: 'auto_assign' | 'suggest' | 'needs_review' | null;
  /** Service Python (fichier JSON ou PostgreSQL côté Python) */
  profile_match_source?: SpeakerProfileMatchSource | null;
  voice_embedding_pipeline?: SpeakerVoiceEmbeddingPipeline | null;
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

export interface AudioArtifactsExportResponse {
  ok: boolean;
  manifest?: Record<string, unknown>;
  error?: string;
}

export interface SpeakerProfile {
  id: string;
  name: string;
  created_at?: string;
}

export interface SpeakersListResponse {
  ok: boolean;
  speakers?: SpeakerProfile[];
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

export interface MeetingChatResponse {
  ok: boolean;
  reply?: string;
  model_used?: string;
  error?: string;
}

@Injectable()
export class AiService {
  private static readonly HTTP_RETRIES = Number.parseInt(process.env.AI_HTTP_RETRIES ?? '2', 10) || 2;
  private static readonly HTTP_BACKOFF_BASE_MS = Number.parseInt(process.env.AI_HTTP_BACKOFF_MS ?? '500', 10) || 500;

  private get baseUrl(): string {
    return AI_SERVICE_URL.replace(/\/$/, '');
  }

  isAvailable(): boolean {
    return !!this.baseUrl;
  }

  private _resolveTimeoutMs(
    stage:
      | 'health'
      | 'vad'
      | 'transcribe'
      | 'diarize'
      | 'summarize'
      | 'structured'
      | 'meeting_chat'
      | 'speaker'
      | 'artifacts',
  ): number {
    const byStage: Record<string, number> = {
      health: Number.parseInt(process.env.AI_TIMEOUT_HEALTH_MS ?? '4000', 10) || 4000,
      vad: Number.parseInt(process.env.AI_TIMEOUT_VAD_MS ?? '60000', 10) || 60000,
      transcribe: Number.parseInt(process.env.AI_TIMEOUT_TRANSCRIBE_MS ?? '420000', 10) || 420000,
      diarize: Number.parseInt(process.env.AI_TIMEOUT_DIARIZE_MS ?? '240000', 10) || 240000,
      summarize: Number.parseInt(process.env.AI_TIMEOUT_SUMMARIZE_MS ?? '120000', 10) || 120000,
      structured: Number.parseInt(process.env.AI_TIMEOUT_STRUCTURED_MS ?? '120000', 10) || 120000,
      meeting_chat: Number.parseInt(process.env.AI_TIMEOUT_MEETING_CHAT_MS ?? '90000', 10) || 90000,
      speaker: Number.parseInt(process.env.AI_TIMEOUT_SPEAKER_MS ?? '45000', 10) || 45000,
      artifacts: Number.parseInt(process.env.AI_TIMEOUT_ARTIFACTS_MS ?? '600000', 10) || 600000,
    };
    return byStage[stage];
  }

  private async _sleep(ms: number): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async _requestJson<T>(
    url: string,
    init: RequestInit,
    stage:
      | 'health'
      | 'vad'
      | 'transcribe'
      | 'diarize'
      | 'summarize'
      | 'structured'
      | 'meeting_chat'
      | 'speaker'
      | 'artifacts',
    retries: number = AiService.HTTP_RETRIES,
  ): Promise<T> {
    let lastError: unknown;
    const timeoutMs = this._resolveTimeoutMs(stage);
    for (let attempt = 0; attempt <= retries; attempt++) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(`timeout:${stage}:${timeoutMs}ms`), timeoutMs);
      try {
        const res = await fetch(url, { ...init, signal: controller.signal });
        if (!res.ok) {
          const text = await res.text();
          throw new Error(`[AI ${stage}] HTTP ${res.status} ${text || res.statusText}`);
        }
        return (await res.json()) as T;
      } catch (error) {
        lastError = error;
        if (attempt < retries) {
          const jitter = Math.floor(Math.random() * 150);
          const backoffMs = AiService.HTTP_BACKOFF_BASE_MS * Math.pow(2, attempt) + jitter;
          console.log(`[AI] retry ${stage} attempt=${attempt + 1}/${retries} backoff=${backoffMs}ms`);
          await this._sleep(backoffMs);
        }
      } finally {
        clearTimeout(timeout);
      }
    }
    throw lastError instanceof Error ? lastError : new Error(String(lastError));
  }

  /** Extensions audio pour lesquelles le service Python peut faire VAD/transcribe (conversion en WAV côté Python si besoin). */
  private static readonly AI_SUPPORTED_EXT = ['.wav', '.webm', '.mp3', '.ogg', '.m4a', '.flac', '.mp4'];

  static isAudioSupportedForAi(filename: string): boolean {
    const ext = path.extname(filename).toLowerCase();
    return this.AI_SUPPORTED_EXT.includes(ext);
  }

  /**
   * Appelle le VAD Python avec le buffer audio. Python convertit en WAV si le fichier n'est pas déjà WAV.
   */
  async runVadWithBuffer(buffer: Buffer, filename: string): Promise<VadResponse | null> {
    if (!this.baseUrl) {
      console.log('[AI] Python non appelé: AI_SERVICE_URL non défini');
      return null;
    }
    if (!AiService.isAudioSupportedForAi(filename)) {
      console.log('[AI] Python non appelé: format non supporté (filename=', filename, ')');
      return null;
    }

    const url = `${this.baseUrl}/vad`;
    console.log('[AI] Appel Python VAD:', url, 'fichier:', filename, 'taille:', buffer.length);
    try {
      // Test de connectivité d’abord (diagnostic)
      const healthUrl = `${this.baseUrl}/health`;
      try {
        const health = await this._requestJson<{ status?: string }>(
          healthUrl,
          { method: 'GET' },
          'health',
          0,
        );
        if (health?.status) console.log('[AI] Health OK – Python joignable');
      } catch (he: unknown) {
        const heMsg = he instanceof Error ? he.message : String(he);
        const heCode = he instanceof Error && (he as NodeJS.ErrnoException).code;
        console.log('[AI] Health check échoué:', heMsg, heCode ?? '', '– vérifiez que le service Python tourne sur', this.baseUrl);
      }

      const form = new FormData();
      const mime = this._mimeFromExt(path.extname(filename));
      form.append('audio', new Blob([new Uint8Array(buffer)], { type: mime }), filename);

      const json = await this._requestJson<VadResponse>(
        url,
        {
          method: 'POST',
          body: form,
        },
        'vad',
      );
      if (json.ok) {
        console.log('[AI] Python VAD OK – segments:', json.vad_segments?.length ?? 0);
      } else {
        console.log('[AI] Python VAD échec (ok=false) –', json.error ?? 'pas de message');
      }
      return json;
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      const code = e instanceof Error && (e as NodeJS.ErrnoException).code;
      const cause = e instanceof Error && (e as Error & { cause?: unknown }).cause;
      const causeStr = cause instanceof Error ? cause.message : cause != null ? String(cause) : '';
      console.log('[AI] Python VAD exception:', err, code ?? '', causeStr ? `cause: ${causeStr}` : '', '– URL:', url);
      return { ok: false, error: code ? `${err} (${code})` : err };
    }
  }

  /**
   * Appelle la transcription Whisper Python (POST /transcribe).
   * À utiliser après VAD pour les enregistrements WAV.
   */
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

  async runTranscribeWithBuffer(
    buffer: Buffer,
    filename: string,
    lang?: string,
    vadSegments?: VadSegment[],
  ): Promise<TranscribeResponse | null> {
    if (!this.baseUrl) return null;
    if (!AiService.isAudioSupportedForAi(filename)) return null;
    const url = new URL(`${this.baseUrl}/transcribe`);
    if (lang && ['fr', 'en', 'ar'].includes(lang)) url.searchParams.set('lang', lang);
    console.log('[AI] Appel Python Transcribe:', url.toString(), 'fichier:', filename);
    try {
      const form = new FormData();
      const mime = this._mimeFromExt(path.extname(filename));
      form.append('audio', new Blob([new Uint8Array(buffer)], { type: mime }), filename);
      if (vadSegments && vadSegments.length > 0) {
        form.append('vad_segments_json', JSON.stringify(vadSegments));
      }
      const json = await this._requestJson<TranscribeResponse>(
        url.toString(),
        { method: 'POST', body: form },
        'transcribe',
      );
      if (json.ok) {
        console.log('[AI] Python Transcribe OK – lang:', json.detected_language, 'segments:', json.segments?.length ?? 0);
      }
      return json;
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      const code = e instanceof Error && (e as NodeJS.ErrnoException).code;
      console.log('[AI] Python Transcribe exception:', err, code ?? '');
      return { ok: false, error: code ? `${err} (${code})` : err };
    }
  }

  /**
   * Appelle la synthèse Python (POST /summarize) : contexte et points clés, pas le transcript intégral.
   */
  async runSummarize(transcript: string, lang: string = 'fr'): Promise<SummarizeResponse | null> {
    if (!this.baseUrl || !transcript?.trim()) return null;
    const url = `${this.baseUrl}/summarize`;
    console.log('[AI] Appel Python Summarize:', url);
    try {
      const json = await this._requestJson<SummarizeResponse>(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transcript: transcript.trim(), lang: lang || 'fr' }),
        },
        'summarize',
      );
      if (json.ok) console.log('[AI] Python Summarize OK, context length:', json.context?.length ?? 0, '| key_points:', json.key_points?.length ?? 0);
      return json;
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      console.log('[AI] Python Summarize exception:', err);
      return { ok: false, error: err };
    }
  }

  /**
   * Appelle la diarisation Python (POST /diarize) : qui parle quand.
   */
  /**
   * Phase 1 (+ optional Phase 2) audio artifacts: per-speaker clips and manifest on disk.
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
    runPhase2: boolean;
    overlapNeedsBranch: boolean;
  }): Promise<AudioArtifactsExportResponse | null> {
    if (!this.baseUrl) return null;
    const url = `${this.baseUrl}/api/audio-artifacts/export`;
    try {
      const form = new FormData();
      const mime = this._mimeFromExt(path.extname(params.filename));
      form.append('audio', new Blob([new Uint8Array(params.wavBuffer)], { type: mime }), params.filename);
      form.append('meeting_id', params.meetingId);
      form.append('storage_dir', params.storageDirAbs);
      form.append('full_wav_basename', params.fullWavBasename);
      form.append('diarization_segments_json', JSON.stringify(params.diarizationSegments));
      form.append('run_phase1', params.runPhase1 ? 'true' : 'false');
      form.append('run_phase2', params.runPhase2 ? 'true' : 'false');
      form.append('overlap_needs_branch', params.overlapNeedsBranch ? 'true' : 'false');
      return await this._requestJson<AudioArtifactsExportResponse>(
        url,
        { method: 'POST', body: form },
        'artifacts',
      );
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      console.log('[AI] export audio artifacts exception:', err);
      return { ok: false, error: err };
    }
  }

  /**
   * Phase 2 only: reads WAV from disk on the Python side (no re-upload).
   * POST /api/audio-artifacts/phase2-from-disk
   */
  async runPhase2AudioArtifactsFromDisk(params: {
    meetingId: string;
    storageDirAbs: string;
    fullWavBasename: string;
    diarizationSegments: unknown[];
    overlapNeedsBranch: boolean;
  }): Promise<AudioArtifactsExportResponse | null> {
    if (!this.baseUrl) return null;
    const url = `${this.baseUrl}/api/audio-artifacts/phase2-from-disk`;
    const body = new URLSearchParams();
    body.set('meeting_id', params.meetingId);
    body.set('storage_dir', params.storageDirAbs);
    body.set('full_wav_basename', params.fullWavBasename);
    body.set('diarization_segments_json', JSON.stringify(params.diarizationSegments));
    body.set('overlap_needs_branch', params.overlapNeedsBranch ? 'true' : 'false');
    try {
      return await this._requestJson<AudioArtifactsExportResponse>(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: body.toString(),
        },
        'artifacts',
      );
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      console.log('[AI] phase2 audio artifacts exception:', err);
      return { ok: false, error: err };
    }
  }

  async runDiarize(
    buffer: Buffer,
    filename: string,
    expectedSpeakers?: number,
  ): Promise<DiarizeResponse | null> {
    if (!this.baseUrl) return null;
    if (!AiService.isAudioSupportedForAi(filename)) return null;
    // `/api/diarize` renvoie diarization_segments + speaker_info (embeddings + match profils Python)
    const url = `${this.baseUrl}/api/diarize`;
    console.log('[AI] Appel Python Diarize:', url, 'fichier:', filename);
    try {
      const form = new FormData();
      const mime = this._mimeFromExt(path.extname(filename));
      form.append('audio', new Blob([new Uint8Array(buffer)], { type: mime }), filename);
      if (Number.isFinite(expectedSpeakers) && (expectedSpeakers as number) >= 2) {
        form.append('expected_speakers', String(Math.min(8, Number(expectedSpeakers))));
      }
      const json = await this._requestJson<DiarizeResponse>(
        url,
        { method: 'POST', body: form },
        'diarize',
      );
      if (json.ok) {
        console.log('[AI] Python Diarize OK – segments:', json.diarization_segments?.length ?? 0);
      }
      return json;
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      console.log('[AI] Python Diarize exception:', err);
      return { ok: false, error: err };
    }
  }

  /**
   * Appelle l'extraction structurée Python (POST /structured) : points clés, actions, décisions.
   */
  async runStructured(transcript: string, lang: string = 'fr'): Promise<StructuredResponse | null> {
    if (!this.baseUrl || !transcript?.trim()) return null;
    const url = `${this.baseUrl}/structured`;
    console.log('[AI] Appel Python Structured:', url);
    try {
      const json = await this._requestJson<StructuredResponse>(
        url,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transcript: transcript.trim(), lang: lang || 'fr' }),
        },
        'structured',
      );
      if (json.ok) {
        console.log(
          '[AI] Python Structured OK –',
          json.key_points?.length ?? 0, 'points,',
          json.actions?.length ?? 0, 'actions,',
          json.decisions?.length ?? 0, 'décisions',
        );
      }
      return json;
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      console.log('[AI] Python Structured exception:', err);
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
          }),
        },
        'meeting_chat',
      );
    } catch (e) {
      const err = e instanceof Error ? e.message : String(e);
      console.log('[AI] Python meeting_chat exception:', err);
      return { ok: false, error: err };
    }
  }

  /** Liste tous les profils vocaux enregistrés. */
  async getSpeakers(): Promise<SpeakersListResponse | null> {
    if (!this.baseUrl) return null;
    try {
      return await this._requestJson<SpeakersListResponse>(
        `${this.baseUrl}/api/speakers`,
        { method: 'GET' },
        'speaker',
      );
    } catch (e) {
      console.log('[AI] getSpeakers exception:', e instanceof Error ? e.message : String(e));
      return null;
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
      console.log('[AI] registerSpeaker exception:', e instanceof Error ? e.message : String(e));
      return null;
    }
  }

  /** Supprime un profil vocal. */
  async deleteSpeaker(profileId: string): Promise<{ ok: boolean } | null> {
    if (!this.baseUrl) return null;
    try {
      return await this._requestJson<{ ok: boolean }>(
        `${this.baseUrl}/api/speakers/${profileId}`,
        { method: 'DELETE' },
        'speaker',
      );
    } catch (e) {
      console.log('[AI] deleteSpeaker exception:', e instanceof Error ? e.message : String(e));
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
      const form = new FormData();
      const mime = this._mimeFromExt(path.extname(filename));
      form.append('audio', new Blob([new Uint8Array(buffer)], { type: mime }), filename);
      return await this._requestJson<EnrollSpeakerPreviewResponse>(
        `${this.baseUrl}/api/speakers/enroll/preview`,
        {
          method: 'POST',
          body: form,
        },
        'speaker',
      );
    } catch (e) {
      console.log('[AI] previewEnrollSpeaker exception:', e instanceof Error ? e.message : String(e));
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
      const form = new FormData();
      const mime = this._mimeFromExt(path.extname(filename));
      form.append('name', name);
      form.append('audio', new Blob([new Uint8Array(buffer)], { type: mime }), filename);
      return await this._requestJson<EnrollSpeakerResponse>(
        `${this.baseUrl}/api/speakers/enroll`,
        {
          method: 'POST',
          body: form,
        },
        'speaker',
      );
    } catch (e) {
      console.log('[AI] enrollSpeaker exception:', e instanceof Error ? e.message : String(e));
      return null;
    }
  }

  /** @deprecated Préférer runVadWithBuffer pour éviter lecture disque. */
  async runVad(filePath: string): Promise<VadResponse | null> {
    if (!this.baseUrl) return null;
    const ext = path.extname(filePath).toLowerCase();
    if (ext !== '.wav') return null;
    if (!existsSync(filePath)) {
      console.log('[AI] Fichier introuvable', filePath);
      return null;
    }
    const fileBuffer = await readFile(filePath);
    return this.runVadWithBuffer(fileBuffer, path.basename(filePath));
  }
}
