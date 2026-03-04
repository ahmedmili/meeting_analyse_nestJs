import {
  Controller,
  Post,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  Body,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join } from 'path';
import { memoryStorage } from 'multer';
import { AiService } from '../ai/ai.service';

const STORAGE_DIR = process.env.STORAGE_DIR ?? 'storage';

function ensureStorageDir() {
  if (!existsSync(STORAGE_DIR)) {
    mkdirSync(STORAGE_DIR, { recursive: true });
  }
}

/** Dérive l'extension du MIME (ex. audio/mp3 -> .mp3) pour respecter le format choisi par le client */
function extFromMime(actualFormat: string | undefined): string {
  if (!actualFormat) return '.webm';
  const m = actualFormat.toLowerCase();
  if (m.includes('mp3') || m.includes('mpeg')) return '.mp3';
  if (m.includes('wav')) return '.wav';
  if (m.includes('ogg')) return '.ogg';
  if (m.includes('mp4')) return '.mp4';
  if (m.includes('webm')) return '.webm';
  return '.webm';
}

/** Assigne un locuteur à chaque segment Whisper par recouvrement maximal. */
function mergeDiarizedTranscript(
  transcriptSegments: { start: number; end: number; text: string }[],
  diarizationSegments: { start_s: number; end_s: number; speaker: string }[],
): { start: number; end: number; text: string; speaker: string }[] {
  return transcriptSegments.map((seg) => {
    let bestSpeaker = 'SPEAKER_0';
    let bestOverlap = 0;
    for (const d of diarizationSegments) {
      const overlap = Math.max(0, Math.min(seg.end, d.end_s) - Math.max(seg.start, d.start_s));
      if (overlap > bestOverlap) {
        bestOverlap = overlap;
        bestSpeaker = d.speaker;
      }
    }
    return { ...seg, speaker: bestSpeaker };
  });
}

/** Résumé : métadonnées + résumé structuré JSON. */
function buildSummaryTemplate(
  title: string,
  meetingDate: string,
  participants: string,
  summaryBody: { context: string; key_points: string[] },
  summaryModel: string,
): { title: string; date: string; participants: string; model: string; context: string; key_points: string[] } {
  const dateLabel =
    meetingDate && !Number.isNaN(Number(meetingDate))
      ? new Date(Number(meetingDate)).toLocaleDateString('fr-FR', {
          day: '2-digit',
          month: '2-digit',
          year: 'numeric',
        })
      : meetingDate || '';
  return {
    title:       title || 'Réunion',
    date:        dateLabel,
    participants: participants || '',
    model:       summaryModel || 'default',
    context:     summaryBody.context    || '',
    key_points:  summaryBody.key_points || [],
  };
}

@Controller('meeting')
export class MeetingController {
  constructor(private readonly aiService: AiService) {}

  @Post()
  @UseInterceptors(
    FileInterceptor('audio', {
      storage: memoryStorage(),
      limits: { fileSize: 500 * 1024 * 1024 }, // 500 MB
    }),
  )
  async createMeeting(
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body('title') title: string,
    @Body('participants') participants: string,
    @Body('meeting_date') meetingDate: string,
    @Body('user_id') userId: string,
    @Body('category_id') categoryId: string,
    @Body('summary_model') summaryModel: string,
    @Body('lang') lang: string,
    @Body('actual_format') actualFormat: string,
    @Body('format') format: string,
  ) {
    if (!file || !file.buffer) {
      throw new BadRequestException('Champ "audio" requis');
    }

    ensureStorageDir();
    const ext = extFromMime(actualFormat || format);
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const filename = `meeting-${unique}${ext}`;
    const filePath = join(STORAGE_DIR, filename);
    writeFileSync(filePath, file.buffer);

    const meetingId = `meeting-${unique}`;
    const body: Record<string, unknown> = {
      meeting_id: meetingId,
      id: meetingId,
      title: title ?? `Enregistrement ${new Date().toISOString()}`,
      file: filename,
      participants: participants ?? '',
      meeting_date: meetingDate,
      user_id: userId,
      category_id: categoryId,
      summary_model: summaryModel,
      lang: lang ?? 'fr',
    };

    const extLower = ext.toLowerCase();
    const aiSupportedExt = ['.wav', '.webm', '.mp3', '.ogg', '.m4a', '.flac', '.mp4'];
    if (this.aiService.isAvailable() && aiSupportedExt.includes(extLower)) {
      const vad = await this.aiService.runVadWithBuffer(file.buffer, filename);
      body.ai_called = true;
      if (vad?.ok && vad.vad_segments) {
        body.vad_segments = vad.vad_segments;
        body.ai_status = 'vad_ok';
        const langParam = (lang ?? '').trim().toLowerCase();
        const effectiveLang = ['fr', 'en', 'ar'].includes(langParam) ? langParam : 'fr';

        // Transcription et diarisation en parallèle
        const [transcribe, diarize] = await Promise.all([
          this.aiService.runTranscribeWithBuffer(file.buffer, filename, effectiveLang !== 'fr' ? effectiveLang : undefined),
          this.aiService.runDiarize(file.buffer, filename),
        ]);

        if (diarize?.ok && diarize.diarization_segments) {
          body.diarization_segments = diarize.diarization_segments;
        }

        if (transcribe?.ok && transcribe.full_text !== undefined) {
          body.transcript = transcribe.full_text;
          body.detected_language = transcribe.detected_language;
          body.transcript_processing_seconds = transcribe.processing_time_seconds;

          // Fusion transcript + locuteurs
          if (diarize?.ok && diarize.diarization_segments && transcribe.segments) {
            body.diarized_transcript = mergeDiarizedTranscript(
              transcribe.segments,
              diarize.diarization_segments,
            );
          } else {
            body.transcript_segments = transcribe.segments;
          }

          // Résumé + sortie structurée en parallèle
          const [summarizer, structured] = await Promise.all([
            this.aiService.runSummarize(transcribe.full_text, effectiveLang),
            this.aiService.runStructured(transcribe.full_text, effectiveLang),
          ]);

          const summaryModelUsed = summarizer?.ok && summarizer.model_used ? summarizer.model_used : 'none';
          body.summary = buildSummaryTemplate(
            body.title as string,
            meetingDate,
            participants ?? '',
            {
              context:    summarizer?.ok ? (summarizer.context    ?? '') : '',
              key_points: summarizer?.ok ? (summarizer.key_points ?? []) : [],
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

    return body;
  }
}
