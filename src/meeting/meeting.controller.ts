import {
  Body,
  BadRequestException,
  Controller,
  ForbiddenException,
  Get,
  InternalServerErrorException,
  Logger,
  MessageEvent,
  NotFoundException,
  Param,
  Post,
  Query,
  Req,
  Res,
  Sse,
  StreamableFile,
  UnauthorizedException,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Request } from 'express';
import { Public } from '../auth/public.decorator';
import { ClerkAuthGuard } from '../auth/clerk-auth.guard';
import { createReadStream, existsSync, mkdirSync, writeFileSync } from 'fs';
import { createHmac, timingSafeEqual } from 'crypto';
import { basename, join } from 'path';
import { memoryStorage } from 'multer';
import { Response } from 'express';
import { AiService, SpeakerInfo, SpeakerVoiceEmbeddingPipeline } from '../ai/ai.service';
import { PrismaService } from '../prisma/prisma.service';
import { PdfService } from '../pdf/pdf.service';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { MeetingProgressService } from './meeting-progress.service';
import { enrichSpeakerInfoFromPrisma } from './speaker-match.util';

const STORAGE_DIR = process.env.STORAGE_DIR ?? 'storage';

function ensureStorageDir() {
  if (!existsSync(STORAGE_DIR)) {
    mkdirSync(STORAGE_DIR, { recursive: true });
  }
}

/** Dérive l'extension du MIME (ex. audio/mp3 -> .mp3) pour respecter le format choisi par le client */
/** Type MIME pour téléchargement du fichier audio stocké (nom de fichier côté disque). */
function audioContentTypeFromStoredName(filename: string): string {
  const ext = ('.' + (filename.split('.').pop() ?? '')).toLowerCase();
  if (ext === '.mp3' || ext === '.mpeg') return 'audio/mpeg';
  if (ext === '.wav') return 'audio/wav';
  if (ext === '.webm') return 'audio/webm';
  if (ext === '.ogg') return 'audio/ogg';
  if (ext === '.m4a' || ext === '.mp4') return 'audio/mp4';
  if (ext === '.flac') return 'audio/flac';
  return 'application/octet-stream';
}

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

/**
 * Assigne un locuteur à chaque segment Whisper.
 * 1) Recouvrement temporel maximal avec la diarisation.
 * 2) Si recouvrement nul (échelle / micro-coupures) : locuteur dont l’intervalle contient le milieu du segment,
 *    sinon celui dont le centre temporel est le plus proche — évite d’attribuer par défaut SPEAKER_0 à tout.
 */
function mergeDiarizedTranscript(
  transcriptSegments: { start: number; end: number; text: string }[],
  diarizationSegments: { start_s: number; end_s: number; speaker: string }[],
): {
  start: number;
  end: number;
  text: string;
  speaker: string;
  speaker_conflict: boolean;
  speaker_confidence: number;
  speaker_assignment: 'default' | 'overlap' | 'midpoint' | 'nearest';
}[] {
  function splitTextIntoClauses(text: string): string[] {
    const t = (text ?? '').trim();
    if (!t) return [];
    const parts = t.match(/[^.!?…]+[.!?…]?/g);
    if (!parts) return [t];
    return parts.map((p) => p.trim()).filter((p) => p.length > 0);
  }

  function assignSpeakerForWindow(
    start: number,
    end: number,
  ): {
    speaker: string;
    speaker_conflict: boolean;
    speaker_confidence: number;
    speaker_assignment: 'default' | 'overlap' | 'midpoint' | 'nearest';
  } {
    const windowDuration = Math.max(0.001, end - start);
    const overlapBySpeaker = new Map<string, number>();
    for (const d of diarizationSegments) {
      const overlap = Math.max(0, Math.min(end, d.end_s) - Math.max(start, d.start_s));
      if (overlap > 0) {
        overlapBySpeaker.set(d.speaker, (overlapBySpeaker.get(d.speaker) ?? 0) + overlap);
      }
    }

    if (overlapBySpeaker.size > 0) {
      const sorted = [...overlapBySpeaker.entries()]
        .map(([speaker, value]) => ({ speaker, value }))
        .sort((a, b) => b.value - a.value);
      const first = sorted[0]?.value ?? 0;
      const second = sorted[1]?.value ?? 0;
      const confidence = Math.max(0, Math.min(1, first / windowDuration));
      const ambiguousByRatio = first > 0 ? second / first >= 0.75 : false;
      const lowConfidence = confidence < 0.55;
      return {
        speaker: sorted[0]?.speaker ?? diarizationSegments[0].speaker,
        speaker_conflict: ambiguousByRatio || lowConfidence,
        speaker_confidence: Number(confidence.toFixed(3)),
        speaker_assignment: 'overlap',
      };
    }

    const mid = (start + end) / 2;
    for (const d of diarizationSegments) {
      if (mid >= d.start_s && mid <= d.end_s) {
        return {
          speaker: d.speaker,
          speaker_conflict: true,
          speaker_confidence: 0.35,
          speaker_assignment: 'midpoint',
        };
      }
    }

    let nearest = diarizationSegments[0].speaker;
    let bestDist = Number.POSITIVE_INFINITY;
    for (const d of diarizationSegments) {
      const dMid = (d.start_s + d.end_s) / 2;
      const dist = Math.abs(mid - dMid);
      if (dist < bestDist) {
        bestDist = dist;
        nearest = d.speaker;
      }
    }
    return {
      speaker: nearest,
      speaker_conflict: true,
      speaker_confidence: 0.2,
      speaker_assignment: 'nearest',
    };
  }

  if (!diarizationSegments.length) {
    return transcriptSegments.map((seg) => ({
      ...seg,
      speaker: 'SPEAKER_0',
      speaker_conflict: true,
      speaker_confidence: 0,
      speaker_assignment: 'default',
    }));
  }

  return transcriptSegments.flatMap((seg) => {
    const segDuration = Math.max(0.001, seg.end - seg.start);
    const overlapBySpeaker = new Map<string, number>();
    for (const d of diarizationSegments) {
      const overlap = Math.max(0, Math.min(seg.end, d.end_s) - Math.max(seg.start, d.start_s));
      if (overlap > 0) {
        overlapBySpeaker.set(d.speaker, (overlapBySpeaker.get(d.speaker) ?? 0) + overlap);
      }
    }

    const sortedOverlaps = [...overlapBySpeaker.entries()]
      .map(([speaker, value]) => ({ speaker, value }))
      .sort((a, b) => b.value - a.value);
    const first = sortedOverlaps[0]?.value ?? 0;
    const second = sortedOverlaps[1]?.value ?? 0;
    const multiSpeakerLikely = first > 0 && second / first >= 0.35;

    // If the ASR segment likely contains multiple speakers, split by clauses and
    // assign each clause using diarization overlaps over its interpolated time window.
    const clauses = splitTextIntoClauses(seg.text);
    if (multiSpeakerLikely && clauses.length >= 2 && segDuration >= 2.5) {
      const totalChars = Math.max(1, clauses.reduce((acc, c) => acc + c.length, 0));
      let cursor = seg.start;
      const out: {
        start: number;
        end: number;
        text: string;
        speaker: string;
        speaker_conflict: boolean;
        speaker_confidence: number;
        speaker_assignment: 'default' | 'overlap' | 'midpoint' | 'nearest';
      }[] = [];

      for (let i = 0; i < clauses.length; i++) {
        const clause = clauses[i];
        const ratio = clause.length / totalChars;
        const next = i === clauses.length - 1 ? seg.end : cursor + segDuration * ratio;
        const assign = assignSpeakerForWindow(cursor, next);
        out.push({
          start: Number(cursor.toFixed(2)),
          end: Number(next.toFixed(2)),
          text: clause,
          ...assign,
        });
        cursor = next;
      }
      return out;
    }

    const assign = assignSpeakerForWindow(seg.start, seg.end);
    return [{ ...seg, ...assign }];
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

function maxVadEndSeconds(vadSegments: { start_s: number; end_s: number }[] | undefined): number {
  if (!vadSegments || vadSegments.length === 0) return 0;
  return vadSegments.reduce((max, seg) => Math.max(max, seg.end_s || 0), 0);
}

function elapsedMs(startMs: number): number {
  return Date.now() - startMs;
}

/** Liste « participants » pour la BDD / résumé : noms reconnus + libellés pour voix non identifiées. */
function buildParticipantsFromDiarization(
  nameMap: Record<string, string>,
  unknownSpeakers: { speaker_id: string }[],
): string {
  const set = new Set<string>();
  for (const n of Object.values(nameMap)) {
    const t = n?.trim();
    if (t) set.add(t);
  }
  for (const u of unknownSpeakers) {
    const id = u.speaker_id?.trim();
    if (id) set.add(`Voix non identifiée (${id})`);
  }
  return [...set].join(', ');
}

/** Cosinus 0–1 → pourcentage affiché (une décimale), plafonné à 100. */
function confidenceToPercent(confidence: number | null | undefined): number | null {
  if (confidence == null || typeof confidence !== 'number' || Number.isNaN(confidence)) return null;
  const pct = Math.round(confidence * 1000) / 10;
  return Math.min(100, Math.max(0, pct));
}

/** Niveau « voix » pour le client : ai = pyannote, classic_ml = MFCC + sklearn, fallback = repli. */
function voiceTierFromPipeline(
  p: string | null | undefined,
): 'ai' | 'classic_ml' | 'fallback' | null {
  if (!p) return null;
  if (p === 'ai_pyannote') return 'ai';
  if (p === 'python_mfcc') return 'classic_ml';
  if (p === 'fallback_single') return 'fallback';
  return null;
}

function firstVoicePipeline(info: Record<string, SpeakerInfo>): SpeakerVoiceEmbeddingPipeline | null {
  for (const v of Object.values(info)) {
    const p = v.voice_embedding_pipeline;
    if (p === 'ai_pyannote' || p === 'python_mfcc' || p === 'fallback_single') return p;
  }
  return null;
}

/** Profil nommé : Nest (Prisma) si enrichissement API, sinon Python (historique / défaut). */
function namedProfileMatchLayer(info: SpeakerInfo): 'python' | 'nest' {
  return info.profile_match_source === 'nest' ? 'nest' : 'python';
}

function safeJsonParse(value: unknown): Record<string, unknown> | null {
  if (value == null) return null;
  if (typeof value === 'object') return value as Record<string, unknown>;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((x) => String(x ?? '').trim()).filter(Boolean);
}

function buildMeetingExportText(meeting: Record<string, unknown>): { txt: string; md: string } {
  const title = String(meeting.title ?? 'Réunion');
  const date = String(meeting.meetingDate ?? meeting.meeting_date ?? '');
  const participants = String(meeting.participants ?? '');
  const transcript = String(meeting.transcript ?? '');

  const summary = safeJsonParse(meeting.summary);
  const summaryContext = String(summary?.context ?? '');
  const summaryPoints = asStringArray(summary?.key_points);
  const summaryModel = String(summary?.model ?? '');

  const structured = safeJsonParse(meeting.structured);
  const actions = asStringArray(structured?.actions);
  const decisions = asStringArray(structured?.decisions);

  const txtParts: string[] = [];
  txtParts.push(`Titre: ${title}`);
  if (date) txtParts.push(`Date: ${date}`);
  if (participants) txtParts.push(`Participants: ${participants}`);
  if (summaryModel) txtParts.push(`Modele: ${summaryModel}`);
  txtParts.push('');
  if (summaryContext) {
    txtParts.push('Resume');
    txtParts.push(summaryContext);
    txtParts.push('');
  }
  if (summaryPoints.length > 0) {
    txtParts.push('Points cles');
    txtParts.push(...summaryPoints.map((p) => `- ${p}`));
    txtParts.push('');
  }
  if (actions.length > 0) {
    txtParts.push('Actions');
    txtParts.push(...actions.map((a) => `- ${a}`));
    txtParts.push('');
  }
  if (decisions.length > 0) {
    txtParts.push('Decisions');
    txtParts.push(...decisions.map((d) => `- ${d}`));
    txtParts.push('');
  }
  if (transcript) {
    txtParts.push('Transcription');
    txtParts.push(transcript);
  }

  const mdParts: string[] = [];
  mdParts.push(`# ${title}`);
  if (date) mdParts.push(`- **Date**: ${date}`);
  if (participants) mdParts.push(`- **Participants**: ${participants}`);
  if (summaryModel) mdParts.push(`- **Modele**: ${summaryModel}`);
  mdParts.push('');
  if (summaryContext) {
    mdParts.push('## Resume');
    mdParts.push(summaryContext);
    mdParts.push('');
  }
  if (summaryPoints.length > 0) {
    mdParts.push('## Points cles');
    mdParts.push(...summaryPoints.map((p) => `- ${p}`));
    mdParts.push('');
  }
  if (actions.length > 0) {
    mdParts.push('## Actions');
    mdParts.push(...actions.map((a) => `- ${a}`));
    mdParts.push('');
  }
  if (decisions.length > 0) {
    mdParts.push('## Decisions');
    mdParts.push(...decisions.map((d) => `- ${d}`));
    mdParts.push('');
  }
  if (transcript) {
    mdParts.push('## Transcription');
    mdParts.push(transcript);
  }

  return { txt: txtParts.join('\n').trim() + '\n', md: mdParts.join('\n').trim() + '\n' };
}

async function retryAsync<T>(
  fn: () => Promise<T>,
  retries: number,
  onRetry?: (attempt: number, error: unknown) => void,
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (error: unknown) {
      lastError = error;
      if (attempt < retries) onRetry?.(attempt + 1, error);
    }
  }
  throw lastError;
}

@UseGuards(ClerkAuthGuard)
@Controller(['meeting', 'meetings'])
export class MeetingController {
  private readonly logger = new Logger(MeetingController.name);
  private static readonly AI_RETRIES = 1;
  constructor(
    private readonly aiService: AiService,
    private readonly prisma: PrismaService,
    private readonly pdfService: PdfService,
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

  /** When Clerk is enforced, only the owner (or legacy rows without user) may access. */
  private assertMeetingVisibleToRequester(
    req: Request,
    ownerUserId: string | null | undefined,
  ): void {
    const secret = process.env.CLERK_SECRET_KEY?.trim();
    if (!secret) {
      return;
    }
    const uid = req.authUserId;
    if (!uid) {
      return;
    }
    if (ownerUserId != null && ownerUserId !== '' && ownerUserId !== uid) {
      throw new ForbiddenException('Accès refusé à cette réunion');
    }
  }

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

  private getProgressStreamSecret(): string {
    return (process.env.PROGRESS_STREAM_SECRET ?? process.env.CLERK_SECRET_KEY ?? '').trim();
  }

  private signProgressToken(meetingId: string, userId: string): string {
    const secret = this.getProgressStreamSecret();
    if (!secret) return '';
    const exp = Math.floor(Date.now() / 1000) + 30 * 60;
    const payloadJson = JSON.stringify({ mid: meetingId, uid: userId, exp });
    const payload = Buffer.from(payloadJson, 'utf-8').toString('base64url');
    const sig = createHmac('sha256', secret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  private verifyProgressToken(meetingId: string, token: string | undefined): void {
    const secret = this.getProgressStreamSecret();
    if (!secret) return;
    const value = (token ?? '').trim();
    if (!value.includes('.')) {
      throw new UnauthorizedException('Jeton de progression invalide');
    }
    const [payload, sig] = value.split('.', 2);
    const expected = createHmac('sha256', secret).update(payload).digest('base64url');
    if (sig.length !== expected.length || !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) {
      throw new UnauthorizedException('Jeton de progression invalide');
    }
    let data: { mid?: string; uid?: string; exp?: number } = {};
    try {
      data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8'));
    } catch {
      throw new UnauthorizedException('Jeton de progression invalide');
    }
    if (data.mid !== meetingId) {
      throw new ForbiddenException('Jeton de progression non autorisé pour cette réunion');
    }
    if (!data.exp || Math.floor(Date.now() / 1000) > data.exp) {
      throw new UnauthorizedException('Jeton de progression expiré');
    }
  }

  @Get('progress/:id/token')
  getProgressToken(
    @Req() req: Request,
    @Param('id') id: string,
  ): { token: string } {
    const secret = this.getProgressStreamSecret();
    if (!secret) {
      return { token: '' };
    }
    const uid = req.authUserId;
    if (!uid) throw new UnauthorizedException();
    return { token: this.signProgressToken(id, uid) };
  }

  /** GET /meeting/progress/:id — flux SSE de progression d'un traitement meeting */
  @Public()
  @Sse('progress/:id')
  progressStream(
    @Param('id') id: string,
    @Query('t') token?: string,
  ): Observable<MessageEvent> {
    this.verifyProgressToken(id, token);
    return this.meetingProgress.stream(id).pipe(
      map((event) => ({ data: JSON.stringify(event) }) as MessageEvent),
    );
  }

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
      this.assertMeetingVisibleToRequester(req, meeting.userId);

      const buffer = await this.pdfService.generateMeetingPdf(meeting as Record<string, unknown>);
      const safeName = (meeting.title ?? id).replace(/[^a-zA-Z0-9_\- ]/g, '').trim().replace(/ /g, '_') || id;

      res.set({
        'Content-Type':        'application/pdf',
        'Content-Disposition': `attachment; filename="reunion-${safeName}.pdf"`,
      });
      return new StreamableFile(buffer);
    } catch (e: unknown) {
      if (e instanceof NotFoundException) {
        throw e;
      }
      const message = e instanceof Error ? e.message : String(e);
      this.logger.error(`[PDF] Génération échouée pour ${id}: ${message}`, (e as any)?.stack);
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
    this.assertMeetingVisibleToRequester(req, meeting.userId);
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
    this.assertMeetingVisibleToRequester(req, meeting.userId);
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

  /** GET /meeting/:id/audio — fichier audio d’origine (dossier storage). */
  @Get(':id/audio')
  async getMeetingAudio(
    @Req() req: Request,
    @Param('id') id: string,
    @Res({ passthrough: true }) res: Response,
  ): Promise<StreamableFile> {
    const meeting = await this.prisma.meeting.findUnique({
      where: { id },
      select: { file: true, title: true, userId: true },
    });
    if (!meeting) throw new NotFoundException(`Réunion introuvable : ${id}`);
    this.assertMeetingVisibleToRequester(req, meeting.userId);
    const raw = (meeting.file ?? '').trim();
    if (!raw) throw new NotFoundException('Aucun fichier audio pour cette réunion');

    const storedName = basename(raw.replace(/\\/g, '/'));
    if (!storedName || storedName === '.' || storedName === '..') {
      throw new NotFoundException('Aucun fichier audio pour cette réunion');
    }
    const filePath = join(STORAGE_DIR, storedName);
    if (!existsSync(filePath)) {
      throw new NotFoundException('Fichier audio introuvable sur le serveur');
    }

    const safeTitle = (meeting.title ?? id).replace(/[^a-zA-Z0-9_\- ]/g, '').trim().replace(/ /g, '_') || id;
    const extFromStored = storedName.includes('.') ? `.${storedName.split('.').pop()}` : '';
    const downloadName = extFromStored ? `reunion-${safeTitle}${extFromStored}` : `reunion-${safeTitle}`;

    res.set({
      'Content-Type': audioContentTypeFromStoredName(storedName),
      'Content-Disposition': `attachment; filename="${downloadName}"`,
    });
    return new StreamableFile(createReadStream(filePath));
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
    const requestStartMs = Date.now();
    const timingsMs: Record<string, number> = {};

    ensureStorageDir();
    const ext = extFromMime(actualFormat || format);
    const unique = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const filename = `meeting-${unique}${ext}`;
    const filePath = join(STORAGE_DIR, filename);
    writeFileSync(filePath, file.buffer);

    const meetingId = (clientMeetingId ?? '').trim() || `meeting-${unique}`;
    this.logStructured('log', 'meeting_received', meetingId, {
      file: filename,
      audio_bytes: file.buffer.length,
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
      summary_model: summaryModel,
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
        () => this.aiService.runVadWithBuffer(file.buffer, filename),
        MeetingController.AI_RETRIES,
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
          () => this.aiService.runDiarize(file.buffer, filename),
          MeetingController.AI_RETRIES,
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
              file.buffer,
              filename,
              effectiveLang,
              useChunking ? vad.vad_segments : undefined,
            ),
          MeetingController.AI_RETRIES,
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

            // Fusion transcript + locuteurs (avec noms résolus si disponibles)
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
              MeetingController.AI_RETRIES,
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
              MeetingController.AI_RETRIES,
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
    // Sauvegarde en base PostgreSQL (non-bloquant : erreur DB ne fait pas échouer la réponse)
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
          summaryModel:                summaryModel,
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
