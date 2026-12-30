import { stripSessionCookie } from './cookie.js';

/**
 * A request's raw headers without the runtime's credentials, for every proxy leg: `Authorization` (the desktop's
 * launcher token) is dropped and `isagi_session` is removed from each `Cookie` (dropped when nothing remains), so
 * neither reaches a proxied backend (Code Server, Chromium's debug port).
 */
export function withoutRuntimeCredentials(rawHeaders: readonly string[]): string[] {
  const kept: string[] = [];
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]!;
    const lower = name.toLowerCase();
    if (lower === 'authorization') continue;
    if (lower === 'cookie') {
      const cookie = stripSessionCookie(rawHeaders[index + 1]!);
      if (cookie !== undefined) kept.push(name, cookie);
      continue;
    }
    kept.push(name, rawHeaders[index + 1]!);
  }
  return kept;
}
