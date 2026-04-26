import { Injectable, Logger } from '@nestjs/common';
import { writeFileSync } from 'fs';
import { join } from 'path';
import { AiService } from '../../ai/ai.service';
import { PrismaService } from '../../prisma/prisma.service';
import { MeetingProgressService } from '../progress/meeting-progress.service';
import { mergeDiarizedTranscript } from './diarize-transcript-merge.util';
import {
  buildSummaryTemplate,
  elapsedMs,
  maxVadEndSeconds,
  retryAsync,
} from './meeting-pipeline-helpers.util';
import { enrichSpeakersAfterDiarization } from './meeting-speaker-enrichment.util';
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

        const useVadGatedTranscribe = Array.isArray(vad.vad_segments) && vad.vad_segments.length > 0;

        this.meetingProgress.emit(meetingId, {
          step: 'who_speaks',
          message: 'Nous analysons qui parle, et à quel moment, tout au long de l’enregistrement…',
        });
        const diarizeStartMs = Date.now();
        const diarize: any = await retryAsync(
          () => (this.aiService.runDiarize as any)(wavBuffer, filename, expectedSpeakers),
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
        if (diarize?.ok && diarize.speaker_info) {
          body.speaker_info = diarize.speaker_info;
        }

        if (
          diarize?.ok &&
          Object.keys((diarize.speaker_info as Record<string, unknown> | undefined) ?? {}).length > 0
        ) {
          this.meetingProgress.emit(meetingId, {
            step: 'match_names',
            message:
              'Nous comparons ces voix avec les personnes que vous avez déjà identifiées lors d’enregistrements précédents…',
          });
        }
        const enriched = await enrichSpeakersAfterDiarization(this.prisma, diarize);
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

        this.meetingProgress.emit(meetingId, {
          step: 'transcribe',
          message: useVadGatedTranscribe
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
              useVadGatedTranscribe ? vad.vad_segments : undefined,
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
          const sanitizedSegments = Array.isArray(transcribe.segments)
            ? transcribe.segments.map((s) => ({ ...s, text: sanitizeAsrText(s.text ?? '') }))
            : [];

          let transcriptText = sanitizeAsrText(transcribe.full_text ?? '');
          if (!transcriptText && sanitizedSegments.length) {
            transcriptText = sanitizedSegments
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

            if (diarize?.ok && diarize.diarization_segments && sanitizedSegments.length) {
              const rawMerged = mergeDiarizedTranscript(
                sanitizedSegments,
                diarize.diarization_segments,
              );
              body.diarized_transcript = rawMerged.map((seg) => ({
                ...seg,
                speaker_id: seg.speaker,
                speaker: nameMap[seg.speaker] ?? seg.speaker,
              }));
            } else {
              body.transcript_segments = sanitizedSegments;
            }

            const summarizeStartMs = Date.now();
            // Summary step intentionally disabled for now to speed up pipeline.
            // Keep previous implementation commented to restore quickly later.
            // this.meetingProgress.emit(meetingId, {
            //   step: 'summary',
            //   message: 'Nous rédigeons une synthèse lisible de la réunion…',
            // });
            // const summarizer = await retryAsync(
            //   () => this.aiService.runSummarize(transcriptText, effectiveLang),
            //   MeetingIngestService.AI_RETRIES,
            //   (attempt, error) => {
            //     this.logStructured('warn', 'ai_retry', meetingId, {
            //       stage: 'summarize',
            //       attempt,
            //       error: error instanceof Error ? error.message : String(error),
            //     });
            //   },
            // );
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

            // Previous summary mapping kept for easy re-enable with `summarizer`.
            // const pySummaryOk = summarizer?.ok === true;
            // const summaryModelUsed =
            //   pySummaryOk && summarizer?.model_used ? summarizer.model_used : 'none';
            // const summaryContext = pySummaryOk
            //   ? (summarizer.context ?? '')
            //   : transcriptText.slice(0, 2000) + (transcriptText.length > 2000 ? '…' : '');
            // const summaryKeyPoints = pySummaryOk
            //   ? (summarizer.key_points ?? [])
            //   : ['Synthèse automatique indisponible — extrait brut du transcript ci-dessus.'];
            const summaryModelUsed = 'disabled_temporarily';
            const summaryContext =
              transcriptText.slice(0, 2000) + (transcriptText.length > 2000 ? '…' : '');
            const summaryKeyPoints = [
              'Synthèse IA temporairement désactivée pour accélérer le pipeline.',
            ];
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
            body.transcript_segments = sanitizedSegments;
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
      const createData: any = {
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
      };
      const updateData: any = {
        title:                       (body.title as string) ?? undefined,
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
      };
      if (body.speaker_info !== undefined) {
        createData.speakerInfo = body.speaker_info as object;
        updateData.speakerInfo = body.speaker_info as object;
      }

      await this.prisma.meeting.upsert({
        where: { id: meetingId },
        create: createData,
        update: updateData,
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
