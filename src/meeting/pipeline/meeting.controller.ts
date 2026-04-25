import {
  Body,
  BadRequestException,
  Controller,
  Get,
  NotFoundException,
  Param,
  Post,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request } from 'express';
import { ClerkAuthGuard } from '../../auth/clerk-auth.guard';
import { existsSync } from 'fs';
import { readFile } from 'fs/promises';
import { basename, join } from 'path';
import { memoryStorage } from 'multer';
import { AiService } from '../../ai/ai.service';
import { PrismaService } from '../../prisma/prisma.service';
import { mergeDiarizedTranscript } from './diarize-transcript-merge.util';
import { buildMeetingChatContextBlock, buildSummaryTemplate, maxVadEndSeconds } from './meeting-pipeline-helpers.util';
import { MeetingIngestService } from './meeting-ingest.service';
import { enrichSpeakersAfterDiarization } from './meeting-speaker-enrichment.util';
import { assertMeetingVisibleToRequester, MEETING_STORAGE_DIR } from '../shared';
import { MeetingProgressService } from '../progress/meeting-progress.service';

@UseGuards(ClerkAuthGuard)
@Controller(['meeting', 'meetings'])
export class MeetingController {
  constructor(
    private readonly aiService: AiService,
    private readonly prisma: PrismaService,
    private readonly meetingIngest: MeetingIngestService,
    private readonly meetingProgress: MeetingProgressService,
  ) {}

  private resolveCreateUserId(req: Request, bodyUserId: string | undefined): string {
    const secret = process.env.CLERK_SECRET_KEY?.trim();
    if (secret) {
      const id = req.authUserId;
      if (!id) {
        throw new UnauthorizedException();
      }
      const b = (bodyUserId ?? '').trim();
      if (b && b !== id) {
        throw new BadRequestException(
          "user_id ne correspond pas à l'utilisateur authentifié",
        );
      }
      return id;
    }
    return (bodyUserId ?? '').trim() || 'default-user';
  }

  /** GET /meeting/:id — détails complets d'une réunion (résultats IA inclus). */
  @Get(':id')
  async getMeetingById(@Req() req: Request, @Param('id') id: string) {
    const meeting = await this.prisma.meeting.findUnique({ where: { id } });
    if (!meeting) throw new NotFoundException(`Réunion introuvable : ${id}`);
    assertMeetingVisibleToRequester(req, meeting.userId);
    return meeting;
  }

  /** POST /meeting/:id/reprocess — relance le pipeline IA depuis l'audio WAV stocké. */
  @Post(':id/reprocess')
  async reprocessMeeting(@Req() req: Request, @Param('id') id: string) {
    const meeting = await this.prisma.meeting.findUnique({ where: { id } });
    if (!meeting) throw new NotFoundException(`Réunion introuvable : ${id}`);
    assertMeetingVisibleToRequester(req, meeting.userId);
    if (!meeting.file) throw new BadRequestException('Aucun audio disponible');

    const filePath = join(MEETING_STORAGE_DIR, basename(meeting.file.replace(/\\/g, '/')));
    if (!existsSync(filePath)) throw new NotFoundException('Fichier audio introuvable sur le serveur');

    const wavBuffer = await readFile(filePath);
    const filename = basename(filePath);
    const effectiveLang = ['fr', 'en', 'ar'].includes((meeting.lang ?? '').toLowerCase())
      ? (meeting.lang as string)
      : 'fr';

    const body: Record<string, unknown> = {
      ai_called: true,
      ai_status: 'processing',
    };

    try {
      this.meetingProgress.emit(id, {
        step: 'load_audio',
        message: 'Fichier existant chargé. Relance du pipeline IA…',
      });

      this.meetingProgress.emit(id, {
        step: 'vad',
        message: "Nous vérifions d'abord où la voix est présente dans l'audio…",
      });
      const vad = await this.aiService.runVadWithBuffer(wavBuffer, filename);
      if (!vad?.ok || !vad.vad_segments?.length) {
        throw new BadRequestException(vad?.error || 'VAD échoué');
      }
      body['vad_segments'] = vad.vad_segments;

      this.meetingProgress.emit(id, {
        step: 'diarize',
        message: 'Nous analysons qui parle et à quel moment…',
      });
      const diarize = await this.aiService.runDiarize(wavBuffer, filename);
      if (diarize?.ok && diarize.diarization_segments) {
        body['diarization_segments'] = diarize.diarization_segments;
      }
      if (diarize?.ok && diarize.speaker_info) {
        body['speaker_info'] = diarize.speaker_info;
      }

      this.meetingProgress.emit(id, {
        step: 'match_names',
        message: 'Nous rapprochons les voix des profils déjà connus…',
      });
      const enriched = await enrichSpeakersAfterDiarization(this.prisma, diarize);
      const { nameMap } = enriched;
      const participantsFromEnrichment = (enriched.participants ?? '').trim();
      const participantsForSummary =
        participantsFromEnrichment || (meeting.participants ?? '') || '';

      this.meetingProgress.emit(id, {
        step: 'transcribe',
        message: "Nous retranscrivons l'audio avec les paramètres mis à jour…",
      });
      const useChunking = maxVadEndSeconds(vad.vad_segments) > 30 * 60;
      const transcribe = await this.aiService.runTranscribeWithBuffer(
        wavBuffer,
        filename,
        effectiveLang,
        useChunking ? vad.vad_segments : undefined,
      );
      if (!transcribe?.ok) {
        throw new BadRequestException(transcribe?.error || 'Transcription échouée');
      }

      const transcriptText =
        (transcribe.full_text ?? '').trim() ||
        (transcribe.segments ?? [])
          .map((s) => (s.text ?? '').trim())
          .filter(Boolean)
          .join(' ')
          .trim();
      if (!transcriptText) throw new BadRequestException('Transcript vide après reprocess');

      body['transcript'] = transcriptText;
      body['detected_language'] = transcribe.detected_language;
      body['transcript_processing_seconds'] = transcribe.processing_time_seconds;

      if (diarize?.ok && diarize.diarization_segments && transcribe.segments) {
        body['diarized_transcript'] = mergeDiarizedTranscript(
          transcribe.segments,
          diarize.diarization_segments,
        ).map((seg) => ({
          ...seg,
          speaker_id: seg.speaker,
          speaker: nameMap[seg.speaker] ?? seg.speaker,
        }));
      }

      this.meetingProgress.emit(id, {
        step: 'summary',
        message: 'Nous mettons à jour le résumé et les points clés…',
      });
      const summarize = await this.aiService.runSummarize(transcriptText, effectiveLang);
      const structured = await this.aiService.runStructured(transcriptText, effectiveLang);
      body['summary'] = buildSummaryTemplate(
        meeting.title ?? 'Réunion',
        meeting.meetingDate ?? '',
        participantsForSummary,
        {
          context: summarize?.context ?? transcriptText.slice(0, 2000),
          key_points: summarize?.key_points ?? [],
        },
        summarize?.model_used ?? 'default',
      );
      body['structured'] = structured?.ok
        ? {
            key_points: structured.key_points ?? [],
            actions: structured.actions ?? [],
            decisions: structured.decisions ?? [],
          }
        : { key_points: [], actions: [], decisions: [] };
      body['ai_status'] = 'reprocess_ok';

      this.meetingProgress.emit(id, {
        step: 'save',
        message: 'Nous sauvegardons les résultats dans la réunion existante…',
      });
      const updateData: any = {
        participants: participantsForSummary,
        transcript: body['transcript'] as string,
        detectedLanguage: body['detected_language'] as string | undefined,
        transcriptProcessingSeconds: body['transcript_processing_seconds'] as number | undefined,
        diarizedTranscript: body['diarized_transcript'] as object | undefined,
        diarizationSegments: body['diarization_segments'] as object | undefined,
        summary: body['summary'] as object | undefined,
        structured: body['structured'] as object | undefined,
        vadSegments: body['vad_segments'] as object | undefined,
        aiCalled: true,
        aiStatus: 'reprocess_ok',
      };
      // New DB column, available after Prisma migration + generate.
      if (body['speaker_info'] !== undefined) {
        updateData.speakerInfo = body['speaker_info'] as object;
      }

      const updated = await this.prisma.meeting.update({
        where: { id },
        data: updateData,
      });

      this.meetingProgress.emit(id, {
        step: 'saved',
        message: 'Traitement terminé. Les nouveaux résultats sont prêts.',
        done: true,
      });
      return updated;
    } catch (error) {
      this.meetingProgress.emit(id, {
        step: 'error',
        message: 'Le retraitement a échoué. Vérifiez les logs et réessayez.',
        done: true,
      });
      throw error;
    }
  }

  /** POST /meeting/:id/chat — assistant Q/R sur le contenu IA de la réunion. */
  @Post(':id/chat')
  async meetingChat(
    @Req() req: Request,
    @Param('id') id: string,
    @Body('message') message: string,
  ): Promise<{ reply: string; model_used?: string }> {
    const meeting = await this.prisma.meeting.findUnique({ where: { id } });
    if (!meeting) throw new NotFoundException(`Réunion introuvable : ${id}`);
    assertMeetingVisibleToRequester(req, meeting.userId);

    const msg = (message ?? '').trim();
    if (!msg) throw new BadRequestException('message requis');
    if (msg.length > 8000) throw new BadRequestException('message trop long (max 8000 caractères)');

    const meetingContext = buildMeetingChatContextBlock(meeting);
    const transcriptExcerpt = (meeting.transcript ?? '').trim().slice(0, 18000);
    if (!meetingContext.trim() && !transcriptExcerpt) {
      throw new BadRequestException('Aucun résumé ni transcription disponible pour cette réunion');
    }

    const langRaw = (meeting.lang ?? 'fr').toLowerCase();
    const lang = ['fr', 'en', 'ar'].includes(langRaw) ? langRaw : 'fr';

    const out = await this.aiService.runMeetingChat({
      message: msg,
      meeting_context: meetingContext,
      transcript_excerpt: transcriptExcerpt,
      lang,
    });
    if (!out) {
      throw new ServiceUnavailableException('Service IA indisponible (AI_SERVICE_URL non défini ou injoignable)');
    }
    if (!out.ok || !(out.reply ?? '').trim()) {
      throw new BadRequestException(out.error || 'Réponse IA vide');
    }
    return { reply: (out.reply ?? '').trim(), model_used: out.model_used };
  }

  @Post()
  @UseInterceptors(
    FileInterceptor('audio', {
      storage: memoryStorage(),
      limits: { fileSize: 500 * 1024 * 1024 }, // 500 MB
    }),
  )
  async createMeeting(
    @Req() req: Request,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body('title') title: string,
    @Body('meeting_date') meetingDate: string,
    @Body('user_id') userId: string,
    @Body('category_id') categoryId: string,
    @Body('summary_model') summaryModel: string,
    @Body('lang') lang: string,
    @Body('actual_format') actualFormat: string,
    @Body('format') format: string,
    @Body('client_meeting_id') clientMeetingId: string,
  ) {
    if (!file || !file.buffer) {
      throw new BadRequestException('Champ "audio" requis');
    }
    const effectiveUserId = this.resolveCreateUserId(req, userId);
    const effectiveSummaryModel = (summaryModel ?? '').trim() || 'default';
    return this.meetingIngest.ingestFromUpload({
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
    });
  }
}
