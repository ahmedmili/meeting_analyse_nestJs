import {
  CanActivate,
  ExecutionContext,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { verifyToken } from '@clerk/backend';
import type { Request } from 'express';
import { IS_PUBLIC_KEY } from './public.decorator';

/** Returns true when Clerk authentication is active (CLERK_SECRET_KEY is set). */
export function isClerkEnforced(): boolean {
  return !!(process.env.CLERK_SECRET_KEY ?? '').trim();
}

/**
 * If `CLERK_SECRET_KEY` is set, requires `Authorization: Bearer <session token>`
 * and sets `req.authUserId` (Clerk user id) after verification.
 * If `CLERK_SECRET_KEY` is unset, allows traffic only outside production unless
 * `CLERK_AUTH_ALLOW_MISSING_SECRET=true` is explicitly configured.
 */
@Injectable()
export class ClerkAuthGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const isPublic = this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);
    if (isPublic) {
      return true;
    }

    const secret = process.env.CLERK_SECRET_KEY?.trim();
    if (!secret) {
      if (this.allowMissingSecret()) {
        return true;
      }
      throw new UnauthorizedException('Authentication is not configured');
    }

    const req = context.switchToHttp().getRequest<Request & { authUserId?: string }>();
    const header = req.headers['authorization'] ?? req.headers['Authorization'];
    const raw = Array.isArray(header) ? header[0] : header;
    if (!raw?.startsWith('Bearer ')) {
      throw new UnauthorizedException('Authentication required');
    }
    const token = raw.slice('Bearer '.length);
    try {
      const { sub } = await verifyToken(token, { secretKey: secret });
      if (typeof sub !== 'string' || !sub) {
        throw new UnauthorizedException('Invalid token');
      }
      req.authUserId = sub;
    } catch (e) {
      if (e instanceof UnauthorizedException) {
        throw e;
      }
      throw new UnauthorizedException('Invalid or expired token');
    }
    return true;
  }

  private allowMissingSecret(): boolean {
    const explicit = (process.env.CLERK_AUTH_ALLOW_MISSING_SECRET ?? '').trim().toLowerCase();
    if (explicit === 'true') {
      const env = (process.env.NODE_ENV ?? '').trim().toLowerCase();
      if (env === 'production') {
        console.warn(
          '[ClerkAuthGuard] CLERK_AUTH_ALLOW_MISSING_SECRET=true is set in production — ' +
            'authentication is DISABLED. Set CLERK_SECRET_KEY to enforce auth.',
        );
      }
      return true;
    }
    // Deny by default when the secret is absent — require an explicit opt-in.
    // NODE_ENV alone is not a reliable signal (staging, CI, misconfigured prod).
    return false;
  }
}
