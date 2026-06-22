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
import { Observable, interval, merge } from 'rxjs';
import { filter, map } from 'rxjs/operators';
import { MeetingProgressService } from './meeting-progress.service';
import type { MeetingProgressEvent } from './meeting-progress.service';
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
    /** Dev sans `CLERK_SECRET_KEY` : même convention que `GET /meetings`. */
    @Query('user_id') userIdQuery?: string,
  ): { token: string } {
    const streamSecret = this.progressTokens.getSecret();
    if (!streamSecret) {
      throw new ServiceUnavailableException('PROGRESS_STREAM_SECRET manquant');
    }

    const clerkSecret = process.env.CLERK_SECRET_KEY?.trim();
    let uid = (req.authUserId ?? '').trim();
    if (clerkSecret) {
      if (!uid) {
        throw new UnauthorizedException();
      }
    } else {
      uid = uid || (userIdQuery ?? '').trim();
      if (!uid) {
        throw new UnauthorizedException(
          'user_id requis (CLERK_SECRET_KEY absent sur le backend)',
        );
      }
    }

    return { token: this.progressTokens.sign(id, uid) };
  }

  /** GET /meeting/progress/:id/status — dernier événement (polling si SSE indisponible). */
  @Public()
  @Get('progress/:id/status')
  getProgressStatus(
    @Param('id') id: string,
    @Query('t') token?: string,
  ): MeetingProgressEvent {
    this.progressTokens.verify(id, token);
    return (
      this.meetingProgress.getLastEvent(id) ?? {
        step: 'waiting',
        message: 'En attente du pipeline IA…',
      }
    );
  }

  /** GET /meeting/progress/:id — flux SSE de progression d'un traitement meeting */
  @Public()
  @Sse('progress/:id')
  progressStream(
    @Param('id') id: string,
    @Query('t') token?: string,
  ): Observable<MessageEvent> {
    this.progressTokens.verify(id, token);

    const events$ = this.meetingProgress.stream(id).pipe(
      map((event) => ({ data: JSON.stringify(event) }) as MessageEvent),
    );

    // Keep-alive during long WhisperX runs (5–15 min without step changes).
    const heartbeat$ = interval(25_000).pipe(
      map(() => {
        const last = this.meetingProgress.getLastEvent(id);
        if (!last || last.done) return null;
        return {
          data: JSON.stringify({
            step: last.step,
            message: last.message,
            heartbeat: true,
            progress_pct: last.progress_pct,
            speaker_count: last.speaker_count,
          }),
        } as MessageEvent;
      }),
      filter((event): event is MessageEvent => event !== null),
    );

    return merge(events$, heartbeat$);
  }
}
