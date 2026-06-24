/**
 * Walk an Error's `cause` chain and produce a single human-readable string.
 *
 * Needed because undici throws bare `Error: terminated` for socket failures; the actual
 * SocketError / ECONNRESET / OOM-killed-worker reason lives in `.cause`. Same applies to
 * `AggregateError` and any wrapper that uses Node's standard cause field.
 */
export function describeErrorChain(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const parts: string[] = [error.message];
  let cause: unknown = (error as { cause?: unknown }).cause;
  const seen = new Set<unknown>([error]);
  while (cause && !seen.has(cause)) {
    seen.add(cause);
    if (cause instanceof Error) {
      const code = (cause as { code?: string }).code;
      parts.push(code ? `${cause.message} (${code})` : cause.message);
      cause = (cause as { cause?: unknown }).cause;
    } else {
      parts.push(String(cause));
      break;
    }
  }
  return parts.join(' ← ');
}
