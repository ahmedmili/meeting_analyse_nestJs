import { SetMetadata } from '@nestjs/common';

export const IS_PUBLIC_KEY = 'clerk_auth_public';

/**
 * Skips Clerk JWT verification (e.g. EventSource for SSE has no custom headers).
 */
export const Public = () => SetMetadata(IS_PUBLIC_KEY, true);
