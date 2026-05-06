import {
  Controller,
  Get,
  MessageEvent,
  Param,
  Query,
  Req,
  ServiceUnavailableException,
  Sse,
  UnauthorizedException,
  UseGuards,
} from '@nestjs/common';
import type { Request } from 'express';
import { Public } from '../../auth/public.decorator';
import { ClerkAuthGuard } from '../../auth/clerk-auth.guard';
import { Observable } from 'rxjs';
import { map } from 'rxjs/operators';
import { MeetingProgressService } from './meeting-progress.service';
import { MeetingProgressTokenService } from './meeting-progress-token.service';

@UseGuards(ClerkAuthGuard)
@Controller(['meeting', 'meetings'])
export class MeetingProgressController {
  constructor(
    private readonly meetingProgress: MeetingProgressService,
    private readonly progressTokens: MeetingProgressTokenService,
  ) {}

  @Get('progress/:id/token')
  getProgressToken(
    @Req() req: Request,
    @Param('id') id: string,
  ): { token: string } {
    const secret = this.progressTokens.getSecret();
    if (!secret) {
      throw new ServiceUnavailableException('PROGRESS_STREAM_SECRET manquant');
    }
    const uid = req.authUserId;
    if (!uid) throw new UnauthorizedException();
    return { token: this.progressTokens.sign(id, uid) };
  }

  /** GET /meeting/progress/:id — flux SSE de progression d'un traitement meeting */
  @Public()
  @Sse('progress/:id')
  progressStream(
    @Param('id') id: string,
    @Query('t') token?: string,
  ): Observable<MessageEvent> {
    this.progressTokens.verify(id, token);
    return this.meetingProgress.stream(id).pipe(
      map((event) => ({ data: JSON.stringify(event) }) as MessageEvent),
    );
  }
}
