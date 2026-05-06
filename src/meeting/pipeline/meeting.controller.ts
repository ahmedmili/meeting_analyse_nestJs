import {
  Body,
  BadGatewayException,
  BadRequestException,
  Controller,
  Delete,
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
import { readFile, unlink } from 'fs/promises';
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
import { CreateMeetingDto, MeetingChatDto } from './dto/meeting.dto';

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

  private mapMeetingResponse(meeting: any): Record<string, unknown> {
    const diarizedRaw = Array.isArray(meeting?.diarizedTranscript)
      ? meeting.diarizedTranscript
      : Array.isArray(meeting?.diarized_transcript)
        ? meeting.diarized_transcript
        : [];

    const diarizedTranscript = diarizedRaw.map((seg: any) => ({
      start: seg?.start,
      end: seg?.end,
      text: seg?.text,
      speaker: seg?.speaker,
      speaker_id: seg?.speaker_id ?? seg?.speaker,
    }));

    return {
      id: meeting?.id,
      title: meeting?.title,
      file: meeting?.file,
      participants: meeting?.participants,
      lang: meeting?.lang,
      meetingDate: meeting?.meetingDate,
      userId: meeting?.userId,
      categoryId: meeting?.categoryId,
      summaryModel: meeting?.summaryModel,
      transcript: meeting?.transcript,
      detectedLanguage: meeting?.detectedLanguage,
      transcriptProcessingSeconds: meeting?.transcriptProcessingSeconds,
      diarizedTranscript,
      speakerInfo: meeting?.speakerInfo ?? null,
      audioArtifacts: meeting?.audioArtifacts ?? null,
      overlap: meeting?.overlap ?? null,
      overlapStrategy: meeting?.overlapStrategy ?? null,
      summary: meeting?.summary ?? null,
      structured: meeting?.structured ?? null,
      aiStatus: meeting?.aiStatus,
      createdAt: meeting?.createdAt,
    };
  }

  /** GET /meeting/:id — détails complets d'une réunion (résultats IA inclus). */
  @Get(':id')
  async getMeetingById(@Req() req: Request, @Param('id') id: string) {
    const meeting = await this.prisma.meeting.findUnique({ where: { id } });
    if (!meeting) throw new NotFoundException(`Réunion introuvable : ${id}`);
    assertMeetingVisibleToRequester(req, meeting.userId);
    return this.mapMeetingResponse(meeting);
  }

  /** DELETE /meeting/:id — supprime une réunion et son audio stocké (si présent). */
  @Delete(':id')
  async deleteMeeting(@Req() req: Request, @Param('id') id: string) {
    const meeting = await this.prisma.meeting.findUnique({ where: { id } });
    if (!meeting) {
      throw new NotFoundException(`Réunion introuvable : ${id}`);
    }
    assertMeetingVisibleToRequester(req, meeting.userId);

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

  /** POST /meeting/:id/reprocess — relance le pipeline IA depuis l'audio WAV stocké. */
  @Post(':id/reprocess')
  async reprocessMeeting(@Req() req: Request, @Param('id') id: string) {
    const existing = await this.prisma.meeting.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException(`Réunion introuvable : ${id}`);
    assertMeetingVisibleToRequester(req, existing.userId);

    const claim = await this.prisma.meeting.updateMany({
      where: { id, NOT: { aiStatus: 'processing' } },
      data: { aiCalled: true, aiStatus: 'processing' },
    });
    if (claim.count === 0) {
      throw new BadRequestException('Un retraitement est déjà en cours pour cette réunion');
    }
    const meeting = existing;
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
      if (!vad) {
        throw new ServiceUnavailableException('Service IA indisponible pendant VAD');
      }
      if (!vad.ok) {
        throw new BadGatewayException(vad.error || 'Échec VAD côté service IA');
      }
      if (!vad.vad_segments?.length) {
        throw new BadRequestException('Aucune parole détectée (VAD vide)');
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
      if (diarize?.ok && diarize.overlap) {
        body['overlap'] = diarize.overlap;
        body['overlap_strategy'] = diarize.overlap_strategy ?? 'detected_only';
      }

      this.meetingProgress.emit(id, {
        step: 'match_names',
        message: 'Nous rapprochons les voix des profils déjà connus…',
      });
      const enriched = await enrichSpeakersAfterDiarization(this.prisma, diarize);
      const { nameMap } = enriched;
      const identityBySpeaker = Object.fromEntries(
        (enriched.pending_speaker_matches ?? []).map((m) => [
          m.speaker_id,
          {
            identity_confidence: m.match_percent != null ? Number((m.match_percent / 100).toFixed(4)) : null,
            identity_mode: m.identity_mode,
          },
        ]),
      ) as Record<string, { identity_confidence: number | null; identity_mode: 'auto_assign' | 'suggest' | 'needs_review' }>;
      const participantsFromEnrichment = (enriched.participants ?? '').trim();
      const participantsForSummary =
        participantsFromEnrichment || (meeting.participants ?? '') || '';

      let reprocessAudioArtifacts: object | undefined;
      let reprocessPhase2FollowUp: { segments: unknown[]; overlapNeedsBranch: boolean } | undefined;
      if (diarize?.ok && this.aiService.isAvailable()) {
        this.meetingProgress.emit(id, {
          step: 'audio_artifacts',
          message: 'Nous exportons les extraits audio par locuteur…',
        });
        const art = await this.meetingIngest.exportAudioArtifactsPhase1(id, wavBuffer, filename, diarize);
        reprocessAudioArtifacts = art.manifest;
        reprocessPhase2FollowUp = art.phase2FollowUp;
        if (art.manifest) {
          body['audioArtifacts'] = art.manifest;
        }
      }

      this.meetingProgress.emit(id, {
        step: 'transcribe',
        message: "Nous retranscrivons l'audio avec les paramètres mis à jour…",
      });
      const useVadGatedTranscribe = Array.isArray(vad.vad_segments) && vad.vad_segments.length > 0;
      const transcribe = await this.aiService.runTranscribeWithBuffer(
        wavBuffer,
        filename,
        effectiveLang,
        useVadGatedTranscribe ? vad.vad_segments : undefined,
      );
      if (!transcribe) {
        throw new ServiceUnavailableException('Service IA indisponible pendant transcription');
      }
      if (!transcribe.ok) {
        throw new BadGatewayException(transcribe.error || 'Échec transcription côté service IA');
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
          identity_confidence: identityBySpeaker[seg.speaker]?.identity_confidence ?? null,
          identity_mode: identityBySpeaker[seg.speaker]?.identity_mode ?? 'needs_review',
        }));
      }

      this.meetingProgress.emit(id, {
        step: 'summary',
        message: 'Nous mettons à jour le résumé et les points clés…',
      });
      // Summary call intentionally disabled for now to reduce reprocess latency.
      // Keep code commented to restore quickly later:
      // const summarize = await this.aiService.runSummarize(transcriptText, effectiveLang);
      const structured = await this.aiService.runStructured(transcriptText, effectiveLang);
      body['summary'] = buildSummaryTemplate(
        meeting.title ?? 'Réunion',
        meeting.meetingDate ?? '',
        participantsForSummary,
        {
          // context: summarize?.context ?? transcriptText.slice(0, 2000),
          // key_points: summarize?.key_points ?? [],
          context: transcriptText.slice(0, 2000),
          key_points: ['Synthèse IA temporairement désactivée pour accélérer le pipeline.'],
        },
        // summarize?.model_used ?? 'default',
        'disabled_temporarily',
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
      if (reprocessAudioArtifacts !== undefined) {
        updateData.audioArtifacts = reprocessAudioArtifacts;
      }

      const updated = await this.prisma.meeting.update({
        where: { id },
        data: updateData,
      });

      this.meetingIngest.scheduleArtifactsPhase2Async(id, filename, reprocessPhase2FollowUp);

      this.meetingProgress.emit(id, {
        step: 'saved',
        message: 'Traitement terminé. Les nouveaux résultats sont prêts.',
        done: true,
      });
      return this.mapMeetingResponse(updated);
    } catch (error) {
      await this.prisma.meeting
        .update({
          where: { id },
          data: { aiCalled: true, aiStatus: 'error' },
        })
        .catch(() => undefined);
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
    @Body() body: MeetingChatDto,
  ): Promise<{ reply: string; model_used?: string }> {
    const meeting = await this.prisma.meeting.findUnique({ where: { id } });
    if (!meeting) throw new NotFoundException(`Réunion introuvable : ${id}`);
    assertMeetingVisibleToRequester(req, meeting.userId);

    const msg = (body?.message ?? '').trim();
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
      throw new BadGatewayException(out.error || 'Réponse IA invalide depuis le service IA');
    }
    return { reply: (out.reply ?? '').trim(), model_used: out.model_used };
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
    if (existing?.aiStatus === 'processing' || existing?.aiStatus === 'queued') {
      return {
        ok: true,
        accepted: true,
        meeting_id: meetingId,
        ai_status: existing.aiStatus,
        message: 'Une ingestion est déjà en cours pour cette réunion',
      };
    }

    await this.prisma.meeting.upsert({
      where: { id: meetingId },
      create: {
        id: meetingId,
        title: body?.title ?? `Enregistrement ${new Date().toISOString()}`,
        userId: effectiveUserId,
        categoryId: body?.category_id ?? null,
        summaryModel: effectiveSummaryModel,
        meetingDate: body?.meeting_date ?? null,
        lang: (body?.lang ?? 'fr') || 'fr',
        aiCalled: true,
        aiStatus: 'queued',
      },
      update: {
        title: body?.title ?? undefined,
        userId: effectiveUserId,
        categoryId: body?.category_id ?? null,
        summaryModel: effectiveSummaryModel,
        meetingDate: body?.meeting_date ?? null,
        lang: (body?.lang ?? 'fr') || 'fr',
        aiCalled: true,
        aiStatus: 'queued',
      },
    });

    void this.meetingIngest.ingestFromUpload({
      file,
      effectiveUserId,
      effectiveSummaryModel,
      title: body?.title ?? '',
      meetingDate: body?.meeting_date ?? '',
      categoryId: body?.category_id ?? '',
      lang: body?.lang ?? 'fr',
      actualFormat: body?.actual_format ?? '',
      format: body?.format ?? '',
      clientMeetingId: meetingId,
      expectedSpeakers,
    }).catch(async (error: unknown) => {
      const msg = error instanceof Error ? error.message : String(error);
      await this.prisma.meeting
        .update({
          where: { id: meetingId },
          data: { aiCalled: true, aiStatus: 'error' },
        })
        .catch(() => undefined);
      console.error(`[MeetingController] Background ingest failed for ${meetingId}:`, msg);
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
