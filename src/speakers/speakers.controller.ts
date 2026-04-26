import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Param,
  Body,
  BadRequestException,
  NotFoundException,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { PrismaService } from '../prisma/prisma.service';
import { AiService } from '../ai/ai.service';

@Controller('speakers')
export class SpeakersController {
  constructor(
    private readonly prisma: PrismaService,
    private readonly aiService: AiService,
  ) {}

  /** GET /speakers — liste tous les profils vocaux */
  @Get()
  async listSpeakers() {
    const speakers = await this.prisma.speakerProfile.findMany({
      select: { id: true, name: true, createdAt: true },
      orderBy: { createdAt: 'desc' },
    });
    return { ok: true, speakers };
  }

  /** POST /speakers — enregistre un profil vocal */
  @Post()
  async createSpeaker(
    @Body()
    body: {
      name: string;
      embedding: number[];
      profile_id?: string;
      meeting_id?: string;
      speaker_id?: string;
    },
  ) {
    if (!body?.name?.trim()) throw new BadRequestException('name est requis');
    if (!Array.isArray(body.embedding) || body.embedding.length === 0) {
      throw new BadRequestException('embedding (number[]) est requis');
    }

    // Si profile_id fourni → ajouter l'embedding au profil existant
    if (body.profile_id) {
      const existing = await this.prisma.speakerProfile.findUnique({
        where: { id: body.profile_id },
      });
      if (existing) {
        const currentEmbeddings = (existing.embeddings as number[][]) ?? [];
        const updated = await this.prisma.speakerProfile.update({
          where: { id: body.profile_id },
          data: {
            name: body.name.trim(),
            embeddings: [...currentEmbeddings, body.embedding],
          },
        });
        const payload = await this.attachMeetingPatchPayload(body, updated.id, updated.name);
        return { ok: true, profile_id: updated.id, name: updated.name, ...payload };
      }
    }

    // Créer un nouveau profil
    const profile = await this.prisma.speakerProfile.create({
      data: {
        name: body.name.trim(),
        embeddings: [body.embedding],
        ...(body.profile_id ? { id: body.profile_id } : {}),
      },
    });
    const payload = await this.attachMeetingPatchPayload(body, profile.id, profile.name);
    return { ok: true, profile_id: profile.id, name: profile.name, ...payload };
  }

  private async attachMeetingPatchPayload(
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
        diarizedTranscript: true,
        speakerInfo: true,
      },
    });
    if (!meeting) {
      return {};
    }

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
      };
    }

    await this.prisma.meeting.update({
      where: { id: meetingId },
      data: {
        diarizedTranscript: patchedTranscript as any,
        ...(speakerInfo ? { speakerInfo: speakerInfo as any } : {}),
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
    if (!file?.buffer) throw new BadRequestException('Champ "audio" requis');
    const filename = file.originalname || 'audio.wav';
    const out = await this.aiService.previewEnrollSpeaker(file.buffer, filename);
    if (!out) {
      throw new BadRequestException(
        "Prévisualisation indisponible (AI_SERVICE_URL non défini, format non supporté, ou service Python indisponible)",
      );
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
    @UploadedFile() file: Express.Multer.File | undefined,
    @Body('name') name: string,
  ) {
    const n = (name ?? '').trim();
    if (!n) throw new BadRequestException('name est requis');
    if (!file?.buffer) throw new BadRequestException('Champ "audio" requis');
    const filename = file.originalname || 'audio.wav';
    const out = await this.aiService.enrollSpeaker(n, file.buffer, filename);
    if (!out) {
      throw new BadRequestException(
        "Enrollment indisponible (AI_SERVICE_URL non défini, format non supporté, ou service Python indisponible)",
      );
    }
    if (!out.ok) {
      throw new BadRequestException(out.error || "Échec de l'enrollment");
    }
    return out;
  }

  /** POST /speakers/enroll/from-meeting — réutilise un embedding déjà stocké sur la réunion. */
  @Post('enroll/from-meeting')
  async enrollFromMeeting(
    @Body() body: { meetingId: string; speakerId: string; name: string; profile_id?: string },
  ) {
    const meetingId = (body?.meetingId ?? '').trim();
    const speakerId = (body?.speakerId ?? '').trim();
    const name = (body?.name ?? '').trim();
    const profileId = (body?.profile_id ?? '').trim() || undefined;
    if (!meetingId) throw new BadRequestException('meetingId est requis');
    if (!speakerId) throw new BadRequestException('speakerId est requis (ex: SPEAKER_0)');
    if (!name) throw new BadRequestException('name est requis');

    const meeting = await this.prisma.meeting.findUnique({
      where: { id: meetingId },
      select: { speakerInfo: true, diarizationSegments: true },
    });
    if (!meeting) throw new NotFoundException('Réunion introuvable');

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

    const out = await this.aiService.registerSpeaker(name, embedding, profileId);
    if (!out) {
      throw new BadRequestException(
        "Enrollment indisponible (AI_SERVICE_URL non défini, ou service Python indisponible)",
      );
    }
    if (!out.ok) {
      throw new BadRequestException(out.error || "Échec de l'enrollment depuis la réunion");
    }
    return {
      ok: true,
      profile_id: out.profile_id,
      name: out.name ?? name,
      source: 'meeting_speaker_info',
      meeting_id: meetingId,
      speaker_id: speakerId,
      embedding_dim: embedding.length,
    };
  }

  /** PUT /speakers/:id — renomme un profil vocal */
  @Put(':id')
  async updateSpeaker(@Param('id') id: string, @Body() body: { name: string }) {
    if (!body?.name?.trim()) throw new BadRequestException('name est requis');
    try {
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
  async deleteSpeaker(@Param('id') id: string) {
    try {
      await this.prisma.speakerProfile.delete({ where: { id } });
      return { ok: true, profile_id: id };
    } catch {
      throw new NotFoundException('Profil introuvable');
    }
  }
}
