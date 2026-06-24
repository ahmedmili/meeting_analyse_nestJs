import {
  Body,
  BadGatewayException,
  BadRequestException,
  Controller,
  Delete,
  ForbiddenException,
  Get,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  ServiceUnavailableException,
  UnauthorizedException,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Prisma } from '@prisma/client';
import type { Request } from 'express';
import { ClerkAuthGuard, isClerkEnforced } from '../../auth';
import { existsSync } from 'fs';
import { unlink } from 'fs/promises';
import { basename, join } from 'path';
import { memoryStorage } from 'multer';
import { AiService } from '../../ai/ai.service';
import { PrismaService } from '../../prisma/prisma.service';
import {
  buildMeetingChatContextBlock,
  buildTranscriptExcerptForChat,
  capMeetingChatHistory,
} from './meeting-pipeline-helpers.util';
import { MeetingIngestService } from './meeting-ingest.service';
import { buildSpeakerListsFromSpeakerInfo } from './meeting-speaker-enrichment.util';
import {
  describeErrorChain,
  MeetingAccessService,
  MEETING_STORAGE_DIR,
  saveMeetingAudioToStorage,
} from '../shared';
import type { SpeakerInfo } from '../../ai/ai.service';
import { MeetingProgressService } from '../progress/meeting-progress.service';
import { CreateMeetingDto, MeetingChatDto } from './dto/meeting.dto';

type PersistedChatMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  model_used?: string;
  sources?: { id: string; score?: number; preview: string }[];
  retrieval_used?: boolean;
  created_at: Date;
};

@UseGuards(ClerkAuthGuard)
@Controller(['meeting', 'meetings'])
export class MeetingController {
  private static readonly MAX_UPLOAD_BYTES =
    Number.parseInt(process.env.MEETING_UPLOAD_MAX_BYTES ?? '', 10) || 200 * 1024 * 1024;

  constructor(
    private readonly aiService: AiService,
    private readonly prisma: PrismaService,
    private readonly meetingIngest: MeetingIngestService,
    private readonly meetingProgress: MeetingProgressService,
    private readonly meetingAccess: MeetingAccessService,
  ) {}

  private resolveCreateUserId(req: Request, bodyUserId: string | undefined): string {
    if (isClerkEnforced()) {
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

  private resolveChatUserId(req: Request, meetingUserId: string | null | undefined): string {
    const authUserId = (req.authUserId ?? '').trim();
    if (authUserId) {
      return authUserId;
    }
    if (isClerkEnforced()) {
      throw new UnauthorizedException();
    }
    return (meetingUserId ?? '').trim() || 'default-user';
  }

  private mapChatMessage(message: {
    id: string;
    role: string;
    content: string;
    modelUsed: string | null;
    sources: Prisma.JsonValue | null;
    retrievalUsed: boolean | null;
    createdAt: Date;
  }): PersistedChatMessage {
    return {
      id: message.id,
      role: message.role === 'assistant' ? 'assistant' : 'user',
      text: message.content,
      model_used: message.modelUsed ?? undefined,
      sources: Array.isArray(message.sources)
        ? (message.sources as { id: string; score?: number; preview: string }[])
        : [],
      retrieval_used: message.retrievalUsed ?? undefined,
      created_at: message.createdAt,
    };
  }

  private mapMeetingResponse(meeting: Record<string, unknown> | null | undefined): Record<string, unknown> {
    const m = (meeting ?? {}) as Record<string, unknown>;
    const diarizedRaw = (Array.isArray(m['diarizedTranscript'])
      ? m['diarizedTranscript']
      : Array.isArray(m['diarized_transcript'])
        ? m['diarized_transcript']
        : []) as Array<Record<string, unknown>>;

    const diarizedTranscript = diarizedRaw.map((seg) => ({
      start: seg?.['start'],
      end: seg?.['end'],
      text: seg?.['text'],
      speaker: seg?.['speaker'],
      speaker_id: seg?.['speaker_id'] ?? seg?.['speaker'],
    }));

    const speakerInfoRaw = (m['speakerInfo'] ?? m['speaker_info']) as
      | Record<string, SpeakerInfo>
      | null
      | undefined;
    const speakerLists = buildSpeakerListsFromSpeakerInfo(speakerInfoRaw);

    return {
      id: m['id'],
      title: m['title'],
      file: m['file'],
      participants: m['participants'],
      lang: m['lang'],
      meetingDate: m['meetingDate'],
      userId: m['userId'],
      categoryId: m['categoryId'],
      summaryModel: m['summaryModel'],
      transcript: m['transcript'],
      detectedLanguage: m['detectedLanguage'],
      transcriptProcessingSeconds: m['transcriptProcessingSeconds'],
      diarizedTranscript,
      speakerInfo: m['speakerInfo'] ?? null,
      audioArtifacts: m['audioArtifacts'] ?? null,
      overlap: m['overlap'] ?? null,
      overlapStrategy: m['overlapStrategy'] ?? null,
      summary: m['summary'] ?? null,
      structured: m['structured'] ?? null,
      aiStatus: m['aiStatus'],
      aiError: m['aiError'] ?? null,
      createdAt: m['createdAt'],
      unknownSpeakers: speakerLists.unknown_speakers,
      pendingSpeakerMatches: speakerLists.pending_speaker_matches,
    };
  }

  /** GET /meeting/:id — détails complets d'une réunion (résultats IA inclus). */
  @Get(':id')
  async getMeetingById(@Req() req: Request, @Param('id') id: string) {
    const meeting = await this.meetingAccess.getVisibleMeeting(req, id);
    return this.mapMeetingResponse(meeting);
  }

  /** DELETE /meeting/:id — supprime une réunion et son audio stocké (si présent). */
  @Delete(':id')
  async deleteMeeting(@Req() req: Request, @Param('id') id: string) {
    const meeting = await this.meetingAccess.getVisibleMeeting(req, id);

    const fileName = (meeting.file ?? '').trim();
    if (fileName) {
      const filePath = join(MEETING_STORAGE_DIR, basename(fileName.replace(/\\/g, '/')));
      if (existsSync(filePath)) {
        try {
          await unlink(filePath);
        } catch {
          // If file deletion fails, still remove DB row to avoid blocking user cleanup.
        }
      }
    }

    await this.prisma.meeting.delete({ where: { id } });
    return { ok: true, id };
  }

  /** POST /meeting/:id/reprocess — relance le pipeline IA depuis l'audio WAV stocké (async). */
  @Post(':id/reprocess')
  async reprocessMeeting(
    @Req() req: Request,
    @Param('id') id: string,
    @Query('force') force?: string,
  ) {
    const existing = await this.meetingAccess.getVisibleMeeting(req, id);

    if (!existing.file) throw new BadRequestException('Aucun audio disponible');

    const filePath = join(MEETING_STORAGE_DIR, basename(existing.file.replace(/\\/g, '/')));
    if (!existsSync(filePath)) throw new NotFoundException('Fichier audio introuvable sur le serveur');

    const allowForce = force === 'true' || force === '1';
    const reprocessingData: Prisma.MeetingUpdateInput = {
      aiCalled: true,
      aiStatus: 'processing',
      aiError: null,
    };
    const claim = await this.prisma.meeting.updateMany({
      where: { id, NOT: { aiStatus: 'processing' } },
      data: reprocessingData,
    });
    if (claim.count === 0) {
      if (!allowForce) {
        throw new BadRequestException('Un retraitement est déjà en cours pour cette réunion');
      }
      await this.prisma.meeting.update({
        where: { id },
        data: reprocessingData,
      });
    }

    const runId = this.meetingIngest.startReprocessRun(id);
    this.meetingProgress.reset(id);
    this.meetingProgress.emit(id, {
      step: 'queued',
      message: 'Retraitement lancé — préparation du pipeline IA…',
    });
    void this.meetingIngest.reprocessFromStoredAudio(id, runId).catch((error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`[MeetingController] Background reprocess failed for ${id}:`, msg);
    });

    return {
      ok: true,
      accepted: true,
      meeting_id: id,
      ai_status: 'processing',
      message: 'Retraitement lancé en arrière-plan',
    };
  }

  /** GET /meeting/:id/chat — historique persistant du chat réunion. */
  @Get(':id/chat')
  async getMeetingChatHistory(
    @Req() req: Request,
    @Param('id') id: string,
  ): Promise<{ messages: PersistedChatMessage[] }> {
    const meeting = await this.meetingAccess.getVisibleMeeting<{ id: string; userId: string | null }>(
      req,
      id,
      { select: { id: true, userId: true } },
    );
    const chatUserId = this.resolveChatUserId(req, meeting.userId);
    const messages = await this.prisma.meetingChatMessage.findMany({
      where: { meetingId: id, userId: chatUserId },
      orderBy: { createdAt: 'asc' },
      take: 300,
    });
    return { messages: messages.map((m) => this.mapChatMessage(m)) };
  }

  /** DELETE /meeting/:id/chat — efface l’historique persistant du chat réunion. */
  @Delete(':id/chat')
  async clearMeetingChatHistory(
    @Req() req: Request,
    @Param('id') id: string,
  ): Promise<{ ok: true; deleted: number }> {
    const meeting = await this.meetingAccess.getVisibleMeeting<{ id: string; userId: string | null }>(
      req,
      id,
      { select: { id: true, userId: true } },
    );
    const chatUserId = this.resolveChatUserId(req, meeting.userId);
    const res = await this.prisma.meetingChatMessage.deleteMany({
      where: { meetingId: id, userId: chatUserId },
    });
    return { ok: true, deleted: res.count };
  }

  /** DELETE /meeting/:id/chat/after/:messageId — truncates chat from that message onward (for edit & resend). */
  @Delete(':id/chat/after/:messageId')
  async truncateChatAfter(
    @Req() req: Request,
    @Param('id') id: string,
    @Param('messageId') messageId: string,
  ): Promise<{ ok: true; deleted: number }> {
    const meeting = await this.meetingAccess.getVisibleMeeting<{ id: string; userId: string | null }>(
      req,
      id,
      { select: { id: true, userId: true } },
    );
    const chatUserId = this.resolveChatUserId(req, meeting.userId);
    const target = await this.prisma.meetingChatMessage.findFirst({
      where: { id: messageId, meetingId: id, userId: chatUserId },
      select: { id: true, createdAt: true },
    });
    if (!target) throw new NotFoundException('Message introuvable');
    const res = await this.prisma.meetingChatMessage.deleteMany({
      where: {
        meetingId: id,
        userId: chatUserId,
        createdAt: { gte: target.createdAt },
      },
    });
    return { ok: true, deleted: res.count };
  }

  /** POST /meeting/:id/chat — assistant Q/R sur le contenu IA de la réunion. */
  @Post(':id/chat')
  async meetingChat(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: MeetingChatDto,
  ): Promise<{
    reply: string;
    model_used?: string;
    sources?: { id: string; score?: number; preview: string }[];
    retrieval_used?: boolean;
    user_message?: PersistedChatMessage;
    assistant_message?: PersistedChatMessage;
  }> {
    const meeting = await this.meetingAccess.getVisibleMeeting(req, id);

    const msg = (body?.message ?? '').trim();
    if (!msg) throw new BadRequestException('message requis');
    if (msg.length > 8000) throw new BadRequestException('message trop long (max 8000 caractères)');

    const meetingContext = buildMeetingChatContextBlock({
      title: meeting.title,
      meetingDate: meeting.meetingDate,
      participants: meeting.participants,
      aiStatus: meeting.aiStatus,
      detectedLanguage: meeting.detectedLanguage,
      summary: meeting.summary,
      structured: meeting.structured,
      diarizedTranscript: meeting.diarizedTranscript,
    });
    let transcriptExcerpt = buildTranscriptExcerptForChat(meeting.transcript ?? '');
    if (!transcriptExcerpt.trim() && Array.isArray(meeting.diarizedTranscript)) {
      const lines = (meeting.diarizedTranscript as { speaker?: string; text?: string }[])
        .map((t) => `${t.speaker ?? '?'}: ${String(t.text ?? '').trim()}`)
        .filter((l) => l.length > 2);
      transcriptExcerpt = buildTranscriptExcerptForChat(lines.join('\n'));
    }
    if (!meetingContext.trim() && !transcriptExcerpt.trim()) {
      throw new BadRequestException('Aucun résumé ni transcription disponible pour cette réunion');
    }

    const langRaw = (meeting.detectedLanguage ?? meeting.lang ?? 'fr').toLowerCase();
    const lang = ['fr', 'en', 'ar'].includes(langRaw) ? langRaw : 'fr';
    const chatUserId = this.resolveChatUserId(req, meeting.userId);
    const savedRecent = await this.prisma.meetingChatMessage.findMany({
      where: { meetingId: id, userId: chatUserId, role: { in: ['user', 'assistant'] } },
      orderBy: { createdAt: 'desc' },
      take: 12,
    });
    const savedHistory = savedRecent
      .slice()
      .reverse()
      .map((m) => ({
        role: m.role === 'assistant' ? 'assistant' as const : 'user' as const,
        content: m.content,
      }));
    const history = capMeetingChatHistory(savedHistory.length ? savedHistory : body.history);
    const userMessage = await this.prisma.meetingChatMessage.create({
      data: {
        meetingId: id,
        userId: chatUserId,
        role: 'user',
        content: msg,
      },
    });

    const out = await this.aiService.runMeetingChat({
      message: msg,
      meeting_context: meetingContext,
      transcript_excerpt: transcriptExcerpt,
      lang,
      history,
    });
    if (!out) {
      throw new ServiceUnavailableException('Service IA indisponible (AI_SERVICE_URL non défini ou injoignable)');
    }
    if (!out.ok || !(out.reply ?? '').trim()) {
      throw new BadGatewayException(out.error || 'Réponse IA invalide depuis le service IA');
    }
    const assistantMessage = await this.prisma.meetingChatMessage.create({
      data: {
        meetingId: id,
        userId: chatUserId,
        role: 'assistant',
        content: (out.reply ?? '').trim(),
        modelUsed: out.model_used ?? null,
        sources: (out.sources ?? []) as Prisma.InputJsonValue,
        retrievalUsed: out.retrieval_used ?? null,
      },
    });
    return {
      reply: (out.reply ?? '').trim(),
      model_used: out.model_used,
      sources: out.sources ?? [],
      retrieval_used: out.retrieval_used ?? false,
      user_message: this.mapChatMessage(userMessage),
      assistant_message: this.mapChatMessage(assistantMessage),
    };
  }

  @Post()
  @UseInterceptors(
    FileInterceptor('audio', {
      storage: memoryStorage(),
      limits: { fileSize: MeetingController.MAX_UPLOAD_BYTES },
    }),
  )
  async createMeeting(
    @Req() req: Request,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body() body: CreateMeetingDto,
  ) {
    const expectedSpeakers = body?.expected_speakers;

    if (!file || !file.buffer) {
      throw new BadRequestException('Champ "audio" requis');
    }
    const effectiveUserId = this.resolveCreateUserId(req, body?.user_id);
    const effectiveSummaryModel = (body?.summary_model ?? '').trim() || 'default';
    const meetingId =
      (body?.client_meeting_id ?? '').trim() ||
      `meeting-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

    const existing = await this.prisma.meeting.findUnique({ where: { id: meetingId } });

    // Ownership guard: a client-supplied ID must not overwrite another user's record.
    if (existing && existing.userId && existing.userId !== effectiveUserId) {
      throw new ForbiddenException('Accès refusé : cette réunion appartient à un autre utilisateur');
    }

    if (existing?.aiStatus === 'processing' || existing?.aiStatus === 'queued') {
      return {
        ok: true,
        accepted: true,
        meeting_id: meetingId,
        ai_status: existing.aiStatus,
        message: 'Une ingestion est déjà en cours pour cette réunion',
      };
    }

    // Audio is the source of truth — persist it to disk BEFORE creating any DB row.
    // If the WAV conversion or write fails, no orphan meeting row gets created and the client gets a hard error.
    let savedAudio;
    try {
      savedAudio = await saveMeetingAudioToStorage(file.buffer);
    } catch (error: unknown) {
      const msg = describeErrorChain(error);
      console.error(`[MeetingController] Audio save failed for ${meetingId}:`, msg, error);
      throw new BadRequestException(`Impossible d'enregistrer l'audio : ${msg}`);
    }

    const upsertCreate: Prisma.MeetingUncheckedCreateInput = {
      id: meetingId,
      title: body?.title ?? `Enregistrement ${new Date().toISOString()}`,
      file: savedAudio.filename,
      userId: effectiveUserId,
      categoryId: body?.category_id ?? null,
      summaryModel: effectiveSummaryModel,
      meetingDate: body?.meeting_date ?? null,
      lang: (body?.lang ?? 'auto') || 'auto',
      aiCalled: true,
      aiStatus: 'queued',
      aiError: null,
    };
    const upsertUpdate: Prisma.MeetingUpdateInput = {
      title: body?.title ?? undefined,
      file: savedAudio.filename,
      userId: effectiveUserId,
      categoryId: body?.category_id ?? null,
      summaryModel: effectiveSummaryModel,
      meetingDate: body?.meeting_date ?? null,
      lang: (body?.lang ?? 'auto') || 'auto',
      aiCalled: true,
      aiStatus: 'queued',
      aiError: null,
    };
    await this.prisma.meeting.upsert({
      where: { id: meetingId },
      create: upsertCreate,
      update: upsertUpdate,
    });

    void this.meetingIngest.ingestFromUpload({
      file,
      preparedAudio: savedAudio,
      effectiveUserId,
      effectiveSummaryModel,
      title: body?.title ?? '',
      meetingDate: body?.meeting_date ?? '',
      categoryId: body?.category_id ?? '',
      lang: body?.lang ?? 'auto',
      actualFormat: body?.actual_format ?? '',
      format: body?.format ?? '',
      clientMeetingId: meetingId,
      expectedSpeakers,
      captureMetadata: {
        capture_preset: body?.capture_preset,
        capture_engine: body?.capture_engine,
        capture_sample_rate: body?.capture_sample_rate,
      },
    }).catch(async (error: unknown) => {
      const msg = describeErrorChain(error);
      await this.prisma.meeting
        .update({
          where: { id: meetingId },
          data: { aiCalled: true, aiStatus: 'error', aiError: msg.slice(0, 4000) } satisfies Prisma.MeetingUpdateInput,
        })
        .catch(() => undefined);
      this.meetingProgress.emit(meetingId, {
        step: 'error',
        message: `Le traitement en arrière-plan a échoué : ${msg}`,
        done: true,
      });
      console.error(`[MeetingController] Background ingest failed for ${meetingId}:`, msg, error);
    });

    return {
      ok: true,
      accepted: true,
      meeting_id: meetingId,
      ai_status: 'processing',
      message: 'Traitement lancé en arrière-plan',
    };
  }
}
