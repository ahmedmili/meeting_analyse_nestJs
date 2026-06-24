import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { isClerkEnforced } from '../../../auth';

/** When Clerk is enforced, only the owner (or legacy rows without user) may access. */
export function assertMeetingVisibleToRequester(
  req: Request,
  ownerUserId: string | null | undefined,
): void {
  if (!isClerkEnforced()) {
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
