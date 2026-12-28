import 'server-only';

/**
 * Pauses calls made with the bot token after Discord refused one.
 *
 * Discord blocks an address that keeps collecting 401 and 403 answers, so every
 * caller of the bot token shares these pauses (within this process).
 */

/** Long enough that refusals cannot add up to a block. */
const REFUSED_PAUSE_MS = 60_000;

/** When each `lookup:guild`, or everything, may call Discord again. */
const refusedUntil = new Map<string, number>();
let globalRefusedUntil = 0;

export function isRefused(pauseKey: string): boolean {
  return Math.max(globalRefusedUntil, refusedUntil.get(pauseKey) ?? 0) > Date.now();
}

/** A 401 is the token itself, so it stops everything; a 403 one server's lookup. */
export function refuse(pauseKey: string, status: 401 | 403): void {
  const now = Date.now();
  if (status === 401) {
    globalRefusedUntil = now + REFUSED_PAUSE_MS;
    return;
  }
  for (const [key, expires] of refusedUntil) {
    if (expires <= now) refusedUntil.delete(key);
  }
  refusedUntil.set(pauseKey, now + REFUSED_PAUSE_MS);
}
