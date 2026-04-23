import 'express-serve-static-core';

declare module 'express-serve-static-core' {
  interface Request {
    /** Set by `ClerkAuthGuard` when `CLERK_SECRET_KEY` is configured. */
    authUserId?: string;
  }
}
