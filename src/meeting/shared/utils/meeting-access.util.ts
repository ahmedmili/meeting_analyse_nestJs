import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';

/** When Clerk is enforced, only the owner (or legacy rows without user) may access. */
export function assertMeetingVisibleToRequester(
  req: Request,
  ownerUserId: string | null | undefined,
): void {
  const secret = process.env.CLERK_SECRET_KEY?.trim();
  if (!secret) {
    return;
  }
  const uid = req.authUserId;
  if (!uid) {
    throw new UnauthorizedException();
  }
  if (ownerUserId != null && ownerUserId !== '' && ownerUserId !== uid) {
    throw new ForbiddenException('Accès refusé à cette réunion');
  }
}
