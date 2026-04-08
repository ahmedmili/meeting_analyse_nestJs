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
} from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

@Controller('speakers')
export class SpeakersController {
  constructor(private readonly prisma: PrismaService) {}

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
    @Body() body: { name: string; embedding: number[]; profile_id?: string },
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
        return { ok: true, profile_id: updated.id, name: updated.name };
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
    return { ok: true, profile_id: profile.id, name: profile.name };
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
