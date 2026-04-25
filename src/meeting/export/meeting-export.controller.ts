import {
  Controller,
  Get,
  InternalServerErrorException,
  Logger,
  NotFoundException,
  Param,
  Query,
  Req,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { Response } from 'express';
import { existsSync } from 'fs';
import { basename, join } from 'path';
import { ClerkAuthGuard } from '../../auth/clerk-auth.guard';
import { PdfService } from '../../pdf/pdf.service';
import { PrismaService } from '../../prisma/prisma.service';
import {
  assertMeetingVisibleToRequester,
  buildMeetingExportText,
  convertWavForDownload,
  ffmpegOutputExt,
  ffmpegOutputMime,
  MEETING_STORAGE_DIR,
  normalizeAudioDownloadFormat,
} from '../shared';

@UseGuards(ClerkAuthGuard)
@Controller(['meeting', 'meetings'])
export class MeetingExportController {
  private readonly logger = new Logger(MeetingExportController.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly pdfService: PdfService,
  ) {}

  /** GET /meeting/:id/pdf — génère et retourne le PDF d'une réunion sauvegardée */
  @Get(':id/pdf')
  async getMeetingPdf(
    @Req() req: Request,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    try {
      const meeting = await this.prisma.meeting.findUnique({ where: { id } });
      if (!meeting) throw new NotFoundException(`Réunion introuvable : ${id}`);
      assertMeetingVisibleToRequester(req, meeting.userId);

      const buffer = await this.pdfService.generateMeetingPdf(meeting as Record<string, unknown>);
      const safeName = (meeting.title ?? id).replace(/[^a-zA-Z0-9_\- ]/g, '').trim().replace(/ /g, '_') || id;

      res.set({
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="reunion-${safeName}.pdf"`,
      });
      return new StreamableFile(buffer);
    } catch (e: unknown) {
      if (e instanceof NotFoundException) {
        throw e;
      }
      const message = e instanceof Error ? e.message : String(e);
      this.logger.error(`[PDF] Génération échouée pour ${id}: ${message}`, (e as Error)?.stack);
      throw new InternalServerErrorException(`PDF generation failed: ${message}`);
    }
  }

  private async streamMeetingTxt(
    req: Request,
    id: string,
    res: Response,
  ): Promise<StreamableFile> {
    const meeting = await this.prisma.meeting.findUnique({ where: { id } });
    if (!meeting) throw new NotFoundException(`Réunion introuvable : ${id}`);
    assertMeetingVisibleToRequester(req, meeting.userId);
    const { txt } = buildMeetingExportText(meeting as Record<string, unknown>);
    const safeName = (meeting.title ?? id).replace(/[^a-zA-Z0-9_\- ]/g, '').trim().replace(/ /g, '_') || id;
    res.set({
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Disposition': `attachment; filename="reunion-${safeName}.txt"`,
    });
    return new StreamableFile(Buffer.from(txt, 'utf-8'));
  }

  /** GET /meeting/:id/txt — export texte brut d'une réunion sauvegardée */
  @Get(':id/txt')
  async getMeetingTxt(
    @Req() req: Request,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return this.streamMeetingTxt(req, id, res);
  }

  @Get(':id/text')
  async getMeetingText(
    @Req() req: Request,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return this.streamMeetingTxt(req, id, res);
  }

  @Get(':id/export/txt')
  async getMeetingExportTxt(
    @Req() req: Request,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return this.streamMeetingTxt(req, id, res);
  }

  private async streamMeetingMd(
    req: Request,
    id: string,
    res: Response,
  ): Promise<StreamableFile> {
    const meeting = await this.prisma.meeting.findUnique({ where: { id } });
    if (!meeting) throw new NotFoundException(`Réunion introuvable : ${id}`);
    assertMeetingVisibleToRequester(req, meeting.userId);
    const { md } = buildMeetingExportText(meeting as Record<string, unknown>);
    const safeName = (meeting.title ?? id).replace(/[^a-zA-Z0-9_\- ]/g, '').trim().replace(/ /g, '_') || id;
    res.set({
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="reunion-${safeName}.md"`,
    });
    return new StreamableFile(Buffer.from(md, 'utf-8'));
  }

  /** GET /meeting/:id/md — export Markdown d'une réunion sauvegardée */
  @Get(':id/md')
  async getMeetingMd(
    @Req() req: Request,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return this.streamMeetingMd(req, id, res);
  }

  @Get(':id/markdown')
  async getMeetingMarkdown(
    @Req() req: Request,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return this.streamMeetingMd(req, id, res);
  }

  @Get(':id/export/md')
  async getMeetingExportMd(
    @Req() req: Request,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    return this.streamMeetingMd(req, id, res);
  }

  /** GET /meeting/:id/audio — fichier audio d'origine (dossier storage). */
  @Get(':id/audio')
  async getMeetingAudio(
    @Req() req: Request,
    @Param('id') id: string,
    @Query('format') formatQuery: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const meeting = await this.prisma.meeting.findUnique({
      where: { id },
      select: { file: true, title: true, userId: true },
    });
    if (!meeting) throw new NotFoundException(`Réunion introuvable : ${id}`);
    assertMeetingVisibleToRequester(req, meeting.userId);
    const raw = (meeting.file ?? '').trim();
    if (!raw) throw new NotFoundException('Aucun fichier audio pour cette réunion');

    const storedName = basename(raw.replace(/\\/g, '/'));
    if (!storedName || storedName === '.' || storedName === '..') {
      throw new NotFoundException('Aucun fichier audio pour cette réunion');
    }
    const filePath = join(MEETING_STORAGE_DIR, storedName);
    if (!existsSync(filePath)) {
      throw new NotFoundException('Fichier audio introuvable sur le serveur');
    }

    const safeTitle = (meeting.title ?? id).replace(/[^a-zA-Z0-9_\- ]/g, '').trim().replace(/ /g, '_') || id;
    const format = normalizeAudioDownloadFormat(formatQuery);
    const downloadName = `reunion-${safeTitle}${ffmpegOutputExt(format)}`;
    const outputBuffer = await convertWavForDownload(filePath, format);

    res.set({
      'Content-Type': ffmpegOutputMime(format),
      'Content-Disposition': `attachment; filename="${downloadName}"`,
    });
    return new StreamableFile(outputBuffer);
  }
}
