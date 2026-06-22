import {
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'crypto';

/**
 * Short-lived signed tokens for opening the meeting progress SSE stream
 * without sending Clerk headers through EventSource.
 */
@Injectable()
export class MeetingProgressTokenService {
  private isTokenRequired(): boolean {
    const force = (process.env.REQUIRE_PROGRESS_STREAM_TOKEN ?? '').toLowerCase();
    if (force === 'true') return true;
    if (force === 'false') return false;
    const isProd = (process.env.NODE_ENV ?? '').toLowerCase() === 'production';
    const hasClerk = !!(process.env.CLERK_SECRET_KEY ?? '').trim();
    return isProd || hasClerk;
  }

  getSecret(): string {
    return (process.env.PROGRESS_STREAM_SECRET ?? process.env.CLERK_SECRET_KEY ?? '').trim();
  }

  sign(meetingId: string, userId: string): string {
    const secret = this.getSecret();
    if (!secret) return '';
    const exp = Math.floor(Date.now() / 1000) + 30 * 60;
    const payloadJson = JSON.stringify({ mid: meetingId, uid: userId, exp });
    const payload = Buffer.from(payloadJson, 'utf-8').toString('base64url');
    const sig = createHmac('sha256', secret).update(payload).digest('base64url');
    return `${payload}.${sig}`;
  }

  verify(meetingId: string, token: string | undefined): void {
    const secret = this.getSecret();
    if (!secret) {
      if (this.isTokenRequired()) {
        throw new UnauthorizedException('Flux de progression non configuré (secret manquant)');
      }
      return;
    }
    const value = (token ?? '').trim();
    const parts = value.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new UnauthorizedException('Jeton de progression invalide');
    }
    const [payload, sig] = parts;
    const expected = createHmac('sha256', secret).update(payload).digest('base64url');
    if (
      sig.length !== expected.length ||
      !timingSafeEqual(Buffer.from(sig), Buffer.from(expected))
    ) {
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
}
