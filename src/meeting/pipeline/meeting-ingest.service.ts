import { Injectable, Logger } from '@nestjs/common';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { AiService, SpeakerInfo, SpeakerVoiceEmbeddingPipeline } from '../../ai/ai.service';
import { PrismaService } from '../../prisma/prisma.service';
import { MeetingProgressService } from '../progress/meeting-progress.service';
import { mergeDiarizedTranscript } from './diarize-transcript-merge.util';
import {
  buildParticipantsFromDiarization,
  buildSummaryTemplate,
  confidenceToPercent,
  elapsedMs,
  firstVoicePipeline,
  maxVadEndSeconds,
  namedProfileMatchLayer,
  retryAsync,
  voiceTierFromPipeline,
} from './meeting-pipeline-helpers.util';
import { convertAnyAudioToWav, enrichSpeakerInfoFromPrisma, ensureMeetingStorageDir, MEETING_STORAGE_DIR } from '../shared';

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
};

@Injectable()
export class MeetingIngestService {
  private static readonly AI_RETRIES = 1;
  private readonly logger = new Logger(MeetingIngestService.name);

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

  /**
   * Pipeline complet: conversion WAV, VAD, diarisation, transcription, résumé, upsert Prisma, réponse client.
   */
  async ingestFromUpload(p: MeetingIngestUploadParams): Promise<Record<string, unknown>> {
    const { file, effectiveUserId, effectiveSummaryModel, title, meetingDate, categoryId, lang, actualFormat, format, clientMeetingId } = p;
    const requestStartMs = Date.now();
    const timingsMs: Record<string, number> = {};

    ensureMeetingStorageDir();
    const ext = '.wav';
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const filename = `meeting-${unique}${ext}`;
    const filePath = join(MEETING_STORAGE_DIR, filename);
    const wavBuffer = await convertAnyAudioToWav(file.buffer);
    writeFileSync(filePath, wavBuffer);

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
      lang: lang ?? 'fr',
    };

    const extLower = ext.toLowerCase();
    const aiSupportedExt = ['.wav', '.webm', '.mp3', '.ogg', '.m4a', '.flac', '.mp4'];
    if (this.aiService.isAvailable() && aiSupportedExt.includes(extLower)) {
      this.meetingProgress.emit(meetingId, {
        step: 'vad',
        message: 'Nous repérons les moments où il y a de la parole dans l’enregistrement…',
      });
      const vadStartMs = Date.now();
      const vad = await retryAsync(
        () => this.aiService.runVadWithBuffer(wavBuffer, filename),
        MeetingIngestService.AI_RETRIES,
        (attempt, error) => {
          this.logStructured('warn', 'ai_retry', meetingId, {
            stage: 'vad',
            attempt,
            error: error instanceof Error ? error.message : String(error),
          });
        },
      );
      timingsMs.vad = elapsedMs(vadStartMs);
      body.ai_called = true;
      if (vad?.ok && vad.vad_segments && vad.vad_segments.length > 0) {
        body.vad_segments = vad.vad_segments;
        body.ai_status = 'vad_ok';
        const langParam = (lang ?? '').trim().toLowerCase();
        const effectiveLang = ['fr', 'en', 'ar'].includes(langParam) ? langParam : 'fr';

        const useChunking = maxVadEndSeconds(vad.vad_segments) > 30 * 60;

        this.meetingProgress.emit(meetingId, {
          step: 'who_speaks',
          message: 'Nous analysons qui parle, et à quel moment, tout au long de l’enregistrement…',
        });
        const diarizeStartMs = Date.now();
        const diarize = await retryAsync(
          () => this.aiService.runDiarize(wavBuffer, filename),
          MeetingIngestService.AI_RETRIES,
          (attempt, error) => {
            this.logStructured('warn', 'ai_retry', meetingId, {
              stage: 'diarize',
              attempt,
              error: error instanceof Error ? error.message : String(error),
            });
          },
        );
        timingsMs.diarize = elapsedMs(diarizeStartMs);

        if (diarize?.ok && diarize.diarization_segments) {
          body.diarization_segments = diarize.diarization_segments;
        }

        let speakerInfo: Record<string, SpeakerInfo> = diarize?.ok
          ? { ...(diarize.speaker_info as Record<string, SpeakerInfo> | undefined) }
          : {};
        if (diarize?.ok && Object.keys(speakerInfo).length > 0) {
          this.meetingProgress.emit(meetingId, {
            step: 'match_names',
            message:
              'Nous comparons ces voix avec les personnes que vous avez déjà identifiées lors d’enregistrements précédents…',
          });
          speakerInfo = await enrichSpeakerInfoFromPrisma(this.prisma, speakerInfo);
        }
        if (diarize?.ok && Object.keys(speakerInfo).length > 0) {
          const vp = firstVoicePipeline(speakerInfo);
          body.speaker_matching = {
            voice_embedding_pipeline: vp,
            voice_tier: voiceTierFromPipeline(vp),
          };
        }
        const nameMap: Record<string, string> = {};
        const unknownSpeakers: {
          speaker_id: string;
          embedding: number[];
          voice_embedding_pipeline: SpeakerVoiceEmbeddingPipeline | null;
          voice_tier: ReturnType<typeof voiceTierFromPipeline>;
          profile_match_source: null;
        }[] = [];
        const pendingSpeakerMatches: {
          speaker_id: string;
          suggested_name: string;
          profile_id: string | null;
          match_percent: number | null;
          embedding: number[];
          profile_match_source: 'python' | 'nest';
          voice_embedding_pipeline: SpeakerVoiceEmbeddingPipeline | null;
          voice_tier: ReturnType<typeof voiceTierFromPipeline>;
        }[] = [];
        for (const [spkId, info] of Object.entries(speakerInfo)) {
          const vPipe = info.voice_embedding_pipeline ?? null;
          const vTier = voiceTierFromPipeline(vPipe);
          if (info.name) {
            nameMap[spkId] = info.name;
            pendingSpeakerMatches.push({
              speaker_id: spkId,
              suggested_name: info.name,
              profile_id: info.profile_id ?? null,
              match_percent: confidenceToPercent(info.confidence),
              embedding: Array.isArray(info.embedding) ? info.embedding : [],
              profile_match_source: namedProfileMatchLayer(info),
              voice_embedding_pipeline: vPipe,
              voice_tier: vTier,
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
        if (unknownSpeakers.length > 0) {
          body.unknown_speakers = unknownSpeakers;
        }
        if (pendingSpeakerMatches.length > 0) {
          body.pending_speaker_matches = pendingSpeakerMatches;
        }
        body.participants = buildParticipantsFromDiarization(nameMap, unknownSpeakers);

        this.meetingProgress.emit(meetingId, {
          step: 'transcribe',
          message: useChunking
            ? 'Nous écoutons l’enregistrement par parties et transcrivons tout le contenu parlé…'
            : 'Nous écoutons l’enregistrement et transcrivons tout ce qui a été dit…',
        });
        const transcribeStartMs = Date.now();
        const transcribe = await retryAsync(
          () =>
            this.aiService.runTranscribeWithBuffer(
              wavBuffer,
              filename,
              effectiveLang,
              useChunking ? vad.vad_segments : undefined,
            ),
          MeetingIngestService.AI_RETRIES,
          (attempt, error) => {
            this.logStructured('warn', 'ai_retry', meetingId, {
              stage: 'transcribe',
              attempt,
              error: error instanceof Error ? error.message : String(error),
            });
          },
        );
        timingsMs.transcribe = elapsedMs(transcribeStartMs);
        timingsMs.transcribe_diarize = (timingsMs.diarize ?? 0) + (timingsMs.transcribe ?? 0);

        if (transcribe?.ok) {
          let transcriptText = (transcribe.full_text ?? '').trim();
          if (!transcriptText && transcribe.segments?.length) {
            transcriptText = transcribe.segments
              .map((s) => (s.text ?? '').trim())
              .filter((t) => t.length > 0)
              .join(' ')
              .trim();
          }

          body.detected_language = transcribe.detected_language;
          body.transcript_processing_seconds = transcribe.processing_time_seconds;
          if (transcribe.chunking?.enabled) {
            body.transcript_chunking = transcribe.chunking;
          }

          if (transcriptText.length > 0) {
            body.transcript = transcriptText;

            if (diarize?.ok && diarize.diarization_segments && transcribe.segments) {
              const rawMerged = mergeDiarizedTranscript(
                transcribe.segments,
                diarize.diarization_segments,
              );
              body.diarized_transcript = rawMerged.map((seg) => ({
                ...seg,
                speaker_id: seg.speaker,
                speaker: nameMap[seg.speaker] ?? seg.speaker,
              }));
            } else {
              body.transcript_segments = transcribe.segments;
            }

            const summarizeStartMs = Date.now();
            this.meetingProgress.emit(meetingId, {
              step: 'summary',
              message: 'Nous rédigeons une synthèse lisible de la réunion…',
            });
            const summarizer = await retryAsync(
              () => this.aiService.runSummarize(transcriptText, effectiveLang),
              MeetingIngestService.AI_RETRIES,
              (attempt, error) => {
                this.logStructured('warn', 'ai_retry', meetingId, {
                  stage: 'summarize',
                  attempt,
                  error: error instanceof Error ? error.message : String(error),
                });
              },
            );
            this.meetingProgress.emit(meetingId, {
              step: 'highlights',
              message: 'Nous repérons les points importants, les actions à suivre et les décisions…',
            });
            const structured = await retryAsync(
              () => this.aiService.runStructured(transcriptText, effectiveLang),
              MeetingIngestService.AI_RETRIES,
              (attempt, error) => {
                this.logStructured('warn', 'ai_retry', meetingId, {
                  stage: 'structured',
                  attempt,
                  error: error instanceof Error ? error.message : String(error),
                });
              },
            );
            timingsMs.summarize_structured = elapsedMs(summarizeStartMs);

            const pySummaryOk = summarizer?.ok === true;
            let summaryModelUsed =
              pySummaryOk && summarizer?.model_used ? summarizer.model_used : 'none';
            let summaryContext = pySummaryOk ? (summarizer.context ?? '') : '';
            let summaryKeyPoints = pySummaryOk ? (summarizer.key_points ?? []) : [];
            if (transcriptText.length > 0 && !pySummaryOk) {
              if (!summaryContext.trim()) {
                summaryContext =
                  transcriptText.slice(0, 2000) + (transcriptText.length > 2000 ? '…' : '');
              }
              if (summaryKeyPoints.length === 0) {
                summaryKeyPoints = [
                  summarizer?.error
                    ? `Synthèse automatique indisponible : ${summarizer.error}`
                    : 'Synthèse automatique indisponible — extrait brut du transcript ci-dessus.',
                ];
              }
              summaryModelUsed = summarizer?.error ? 'erreur_synthese' : 'extrait_transcript';
            }
            body.summary = buildSummaryTemplate(
              body.title as string,
              meetingDate,
              String(body.participants ?? ''),
              {
                context:    summaryContext,
                key_points: summaryKeyPoints,
              },
              summaryModelUsed,
            );

            if (structured?.ok) {
              body.structured = {
                key_points: structured.key_points ?? [],
                actions:    structured.actions ?? [],
                decisions:  structured.decisions ?? [],
              };
            }
          } else {
            body.transcript_segments = transcribe.segments;
            body.transcript_error =
              'Transcription vide : aucun texte exploitable pour le résumé (vérifiez la langue / le modèle Whisper).';
          }
        } else if (transcribe && !transcribe.ok) {
          body.transcript_error = transcribe.error;
        }
      } else if (vad && !vad.ok) {
        body.vad_error = vad.error;
        body.ai_status = 'vad_error';
      } else {
        body.ai_status = 'vad_no_response';
      }
    } else {
      body.ai_called = false;
      body.ai_skip_reason = !this.aiService.isAvailable()
        ? 'AI_SERVICE_URL not set'
        : !aiSupportedExt.includes(extLower)
          ? `format ${ext} not supported for AI (use wav, webm, mp3, ogg, m4a)`
          : 'no file path';
    }

    this.meetingProgress.emit(meetingId, {
      step: 'saving',
      message: 'Nous enregistrons la réunion et le compte-rendu dans votre espace…',
    });
    try {
      const dbStartMs = Date.now();
      await this.prisma.meeting.upsert({
        where: { id: meetingId },
        create: {
          id:                          meetingId,
          title:                       (body.title as string) ?? '',
          file:                        filename,
          participants:                String(body.participants ?? ''),
          lang:                        (lang ?? 'fr'),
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
          vadSegments:                 (body.vad_segments as object | undefined),
          aiCalled:                    (body.ai_called as boolean | undefined),
          aiStatus:                    (body.ai_status as string | undefined),
        },
        update: {
          transcript:                  (body.transcript as string | undefined),
          detectedLanguage:            (body.detected_language as string | undefined),
          transcriptProcessingSeconds: (body.transcript_processing_seconds as number | undefined),
          diarizedTranscript:          (body.diarized_transcript as object | undefined),
          diarizationSegments:         (body.diarization_segments as object | undefined),
          summary:                     (body.summary as object | undefined),
          structured:                  (body.structured as object | undefined),
          vadSegments:                 (body.vad_segments as object | undefined),
          aiCalled:                    (body.ai_called as boolean | undefined),
          aiStatus:                    (body.ai_status as string | undefined),
        },
      });
      timingsMs.db = elapsedMs(dbStartMs);
      timingsMs.total = elapsedMs(requestStartMs);
      body.processing_metrics = { timings_ms: timingsMs };
      this.logStructured('log', 'meeting_saved', meetingId, {
        ai_called: body.ai_called ?? false,
        ai_status: body.ai_status ?? null,
        timings_ms: timingsMs,
      });
      this.meetingProgress.emit(meetingId, {
        step: 'saved',
        message: 'C’est terminé : votre réunion est enregistrée.',
        done: true,
      });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      const code = (e as any)?.code ?? '';
      const meta = (e as any)?.meta ?? {};
      this.logger.error(`[DB] Sauvegarde échouée pour ${meetingId} — ${code} ${msg}`, (e as any)?.stack);
      body.db_error = `${code} ${msg} ${JSON.stringify(meta)}`;
      timingsMs.total = elapsedMs(requestStartMs);
      body.processing_metrics = { timings_ms: timingsMs };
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
    }

    return body;
  }
}
