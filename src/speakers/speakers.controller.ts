import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  BadRequestException,
  BadGatewayException,
  NotFoundException,
  ServiceUnavailableException,
  UnauthorizedException,
  UploadedFile,
  UseInterceptors,
  UseGuards,
  Req,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Prisma } from '@prisma/client';
import type { Request } from 'express';
import { memoryStorage } from 'multer';
import { PrismaService } from '../prisma/prisma.service';
import { AiService } from '../ai/ai.service';
import { ClerkAuthGuard, isClerkEnforced } from '../auth';
import { assertMeetingVisibleToRequester } from '../meeting/shared';
import { CreateSpeakerDto, EnrollFromMeetingDto, UpdateSpeakerDto } from './dto/speaker.dto';

@UseGuards(ClerkAuthGuard)
@Controller('speakers')
export class SpeakersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly aiService: AiService,
  ) {}

  private normalizeEmbedding(value: unknown): number[] {
    if (!Array.isArray(value) || value.length === 0) {
      throw new BadRequestException('embedding (number[]) est requis');
    }
    if (value.length > 4096) {
      throw new BadRequestException('embedding trop long (max 4096)');
    }
    const embedding = value.map((n) => Number(n));
    if (embedding.some((n) => !Number.isFinite(n))) {
      throw new BadRequestException('embedding doit contenir uniquement des nombres valides');
    }
    return embedding;
  }

  private requireAuthenticatedRequester(req: Request): void {
    const forceAuth = (process.env.REQUIRE_AUTH_FOR_SPEAKERS ?? '').toLowerCase() === 'true';
    if ((forceAuth || isClerkEnforced()) && !req.authUserId) {
      throw new UnauthorizedException('Authentication required for speaker operations');
    }
  }

  private resolveSpeakerOwnerId(req: Request): string | null {
    const uid = (req.authUserId ?? '').trim();
    return uid || null;
  }

  private async assertSpeakerOwner(req: Request, profileId: string): Promise<void> {
    const ownerId = this.resolveSpeakerOwnerId(req);
    const profile = await this.prisma.speakerProfile.findUnique({
      where: { id: profileId },
      select: { id: true, userId: true },
    });
    if (!profile) {
      throw new NotFoundException('Profil introuvable');
    }
    // Backward compatibility for legacy rows without userId:
    // allow access only if requester is authenticated and row is unowned.
    if (profile.userId && profile.userId !== ownerId) {
      throw new NotFoundException('Profil introuvable');
    }
  }

  /** GET /speakers — liste tous les profils vocaux */
  @Get()
  async listSpeakers(@Req() req: Request) {
    this.requireAuthenticatedRequester(req);
    const ownerId = this.resolveSpeakerOwnerId(req);
    const speakers = await this.prisma.speakerProfile.findMany({
      where: ownerId ? { OR: [{ userId: ownerId }, { userId: null }] } : undefined,
      select: { id: true, name: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
    return { ok: true, speakers };
  }

  /** POST /speakers — enregistre un profil vocal */
  @Post()
  async createSpeaker(
    @Req() req: Request,
    @Body() body: CreateSpeakerDto,
  ) {
    this.requireAuthenticatedRequester(req);
    if (!body?.name?.trim()) throw new BadRequestException('name est requis');
    const normalizedEmbedding = this.normalizeEmbedding(body.embedding as unknown);
    const ownerId = this.resolveSpeakerOwnerId(req);

    // Si profile_id fourni → ajouter l'embedding au profil existant
    if (body.profile_id) {
      const existing = await this.prisma.speakerProfile.findUnique({
        where: { id: body.profile_id },
      });
      if (existing) {
        if (existing.userId && existing.userId !== ownerId) {
          throw new NotFoundException('Profil introuvable');
        }
        const currentEmbeddings = (existing.embeddings as number[][]) ?? [];
        const updated = await this.prisma.speakerProfile.update({
          where: { id: body.profile_id },
          data: {
            name: body.name.trim(),
            embeddings: [...currentEmbeddings, normalizedEmbedding],
            userId: existing.userId ?? ownerId,
          },
        });
        const payload = await this.attachMeetingPatchPayload(req, body, updated.id, updated.name);
        return { ok: true, profile_id: updated.id, name: updated.name, ...payload };
      }
    }

    // Créer un nouveau profil
    const profile = await this.prisma.speakerProfile.create({
      data: {
        name: body.name.trim(),
        userId: ownerId,
        embeddings: [normalizedEmbedding],
        ...(body.profile_id ? { id: body.profile_id } : {}),
      },
    });
    const payload = await this.attachMeetingPatchPayload(req, body, profile.id, profile.name);
    return { ok: true, profile_id: profile.id, name: profile.name, ...payload };
  }

  private async attachMeetingPatchPayload(
    req: Request,
    body: { meeting_id?: string; speaker_id?: string },
    profileId: string,
    speakerName: string,
  ): Promise<Record<string, unknown>> {
    const meetingId = (body.meeting_id ?? '').trim();
    const speakerId = (body.speaker_id ?? '').trim();
    if (!meetingId || !speakerId) {
      return {};
    }
    const meeting = await this.prisma.meeting.findUnique({
      where: { id: meetingId },
      select: {
        id: true,
        userId: true,
        diarizedTranscript: true,
        speakerInfo: true,
      },
    });
    if (!meeting) {
      return {};
    }
    assertMeetingVisibleToRequester(req, (meeting as { userId?: string | null }).userId);

    const diarizedTranscript = Array.isArray(meeting.diarizedTranscript)
      ? (meeting.diarizedTranscript as Record<string, unknown>[])
      : [];
    const patchedTranscript = diarizedTranscript.map((turn) => {
      const turnSpeakerId =
        (typeof turn['speaker_id'] === 'string' ? turn['speaker_id'] : '').trim() ||
        (typeof turn['speaker'] === 'string' ? turn['speaker'] : '').trim();
      if (turnSpeakerId !== speakerId) {
        return turn;
      }
      return {
        ...turn,
        speaker_id: speakerId,
        speaker: speakerName,
      };
    });

    const speakerInfo =
      meeting.speakerInfo && typeof meeting.speakerInfo === 'object'
        ? ({ ...(meeting.speakerInfo as Record<string, any>) } as Record<string, any>)
        : null;
    if (speakerInfo && speakerInfo[speakerId] && typeof speakerInfo[speakerId] === 'object') {
      speakerInfo[speakerId] = {
        ...speakerInfo[speakerId],
        name: speakerName,
        profile_id: profileId,
        identity_mode: 'user_confirmed',
      };
    }

    await this.prisma.meeting.update({
      where: { id: meetingId },
      data: {
        diarizedTranscript: patchedTranscript as unknown as Prisma.InputJsonValue,
        ...(speakerInfo ? { speakerInfo: speakerInfo as unknown as Prisma.InputJsonValue } : {}),
      },
    });

    return {
      meeting_id: meetingId,
      speaker_id: speakerId,
      meeting_patch: {
        diarized_transcript: patchedTranscript,
        speaker_info: speakerInfo,
      },
    };
  }

  /** POST /speakers/enroll/preview — évalue un audio de référence sans enregistrer. */
  @Post('enroll/preview')
  @UseInterceptors(
    FileInterceptor('audio', {
      storage: memoryStorage(),
      limits: { fileSize: 100 * 1024 * 1024 },
    }),
  )
  async previewEnrollSpeaker(@UploadedFile() file: Express.Multer.File | undefined) {
    // Guard still allows local dev without Clerk; this endpoint remains auth-guarded
    // and can be forced strict with REQUIRE_AUTH_FOR_SPEAKERS=true.
    if (!file?.buffer) throw new BadRequestException('Champ "audio" requis');
    const filename = file.originalname || 'audio.wav';
    const out = await this.aiService.previewEnrollSpeaker(file.buffer, filename);
    if (!out) {
      throw new ServiceUnavailableException(
        "Prévisualisation indisponible (AI_SERVICE_URL non défini, format non supporté, ou service Python indisponible)",
      );
    }
    if (!out.ok) {
      throw new BadGatewayException(out.error || 'Échec côté service IA');
    }
    return out;
  }

  /** POST /speakers/enroll — crée un profil depuis un audio de référence. */
  @Post('enroll')
  @UseInterceptors(
    FileInterceptor('audio', {
      storage: memoryStorage(),
      limits: { fileSize: 100 * 1024 * 1024 },
    }),
  )
  async enrollSpeaker(
    @Req() req: Request,
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body('name') name: string,
  ) {
    this.requireAuthenticatedRequester(req);
    const n = (name ?? '').trim();
    if (!n) throw new BadRequestException('name est requis');
    if (!file?.buffer) throw new BadRequestException('Champ "audio" requis');
    const filename = file.originalname || 'audio.wav';
    const out = await this.aiService.enrollSpeaker(n, file.buffer, filename);
    if (!out) {
      throw new ServiceUnavailableException(
        "Enrollment indisponible (AI_SERVICE_URL non défini, format non supporté, ou service Python indisponible)",
      );
    }
    if (!out.ok) {
      throw new BadGatewayException(out.error || "Échec de l'enrollment");
    }
    if (out.profile_id) {
      await this.prisma.speakerProfile
        .update({
          where: { id: out.profile_id },
          data: { name: out.name ?? n, userId: this.resolveSpeakerOwnerId(req) },
        })
        .catch(() => undefined);
    }
    return out;
  }

  /** POST /speakers/enroll/from-meeting — réutilise un embedding déjà stocké sur la réunion. */
  @Post('enroll/from-meeting')
  async enrollFromMeeting(
    @Req() req: Request,
    @Body() body: EnrollFromMeetingDto,
  ) {
    this.requireAuthenticatedRequester(req);
    const meetingId = (body?.meetingId ?? '').trim();
    const speakerId = (body?.speakerId ?? '').trim();
    const name = (body?.name ?? '').trim();
    const profileId = (body?.profile_id ?? '').trim() || undefined;
    if (!meetingId) throw new BadRequestException('meetingId est requis');
    if (!speakerId) throw new BadRequestException('speakerId est requis (ex: SPEAKER_0)');
    if (!name) throw new BadRequestException('name est requis');

    const meeting = await this.prisma.meeting.findUnique({
      where: { id: meetingId },
      select: { speakerInfo: true, diarizationSegments: true, userId: true },
    });
    if (!meeting) throw new NotFoundException('Réunion introuvable');
    assertMeetingVisibleToRequester(req, meeting.userId);

    const speakerInfo = (meeting.speakerInfo as Record<string, any> | null) ?? null;
    if (!speakerInfo || typeof speakerInfo !== 'object') {
      throw new BadRequestException(
        "Aucun speaker_info enregistré pour cette réunion. Relancez l'analyse IA ou utilisez /speakers/enroll (audio).",
      );
    }
    const entry = speakerInfo[speakerId];
    const embedding = Array.isArray(entry?.embedding) ? entry.embedding : [];
    if (!embedding.length) {
      throw new BadRequestException(
        `Embedding introuvable pour ${speakerId}. Speakers disponibles: ${Object.keys(speakerInfo).join(', ') || 'aucun'}.`,
      );
    }

    const ownerId = this.resolveSpeakerOwnerId(req);
    let persisted: { id: string; name: string };
    if (profileId) {
      const existing = await this.prisma.speakerProfile.findUnique({ where: { id: profileId } });
      if (existing) {
        if (existing.userId && existing.userId !== ownerId) {
          throw new NotFoundException('Profil introuvable');
        }
        const currentEmbeddings = (existing.embeddings as number[][]) ?? [];
        persisted = await this.prisma.speakerProfile.update({
          where: { id: profileId },
          data: {
            name,
            embeddings: [...currentEmbeddings, embedding],
            userId: existing.userId ?? ownerId,
          },
        });
      } else {
        persisted = await this.prisma.speakerProfile.create({
          data: {
            id: profileId,
            name,
            userId: ownerId,
            embeddings: [embedding],
          },
        });
      }
    } else {
      persisted = await this.prisma.speakerProfile.create({
        data: {
          name,
          userId: ownerId,
          embeddings: [embedding],
        },
      });
    }
    return {
      ok: true,
      profile_id: persisted.id,
      name: persisted.name,
      source: 'meeting_speaker_info',
      meeting_id: meetingId,
      speaker_id: speakerId,
      embedding_dim: embedding.length,
    };
  }

  /** PUT /speakers/:id — renomme un profil vocal */
  @Put(':id')
  async updateSpeaker(
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: UpdateSpeakerDto,
  ) {
    this.requireAuthenticatedRequester(req);
    if (!body?.name?.trim()) throw new BadRequestException('name est requis');
    try {
      await this.assertSpeakerOwner(req, id);
      const updated = await this.prisma.speakerProfile.update({
        where: { id },
        data: { name: body.name.trim() },
      });
      return { ok: true, profile_id: updated.id, name: updated.name };
    } catch {
      throw new NotFoundException('Profil introuvable');
    }
  }

  /** DELETE /speakers/:id — supprime un profil vocal */
  @Delete(':id')
  async deleteSpeaker(@Req() req: Request, @Param('id') id: string) {
    this.requireAuthenticatedRequester(req);
    try {
      await this.assertSpeakerOwner(req, id);
      await this.prisma.speakerProfile.delete({ where: { id } });
      return { ok: true, profile_id: id };
    } catch {
      throw new NotFoundException('Profil introuvable');
    }
  }
}
