/**
 * Waiting for the router's acknowledgement before answering Discord.
 *
 * The gateway router hands a fresh command over while its "thinking…" is
 * still on the wire, then records whether Discord accepted it under
 * `discordAckKey`. A bot running that command may join voice and search in the
 * meantime, but its first response has to wait: until the acknowledgement
 * lands there is no reply to edit.
 *
 * A short poll rather than a blocking read, because the subscriber's blocking
 * connection is busy taking the next command. The acknowledgement normally
 * lands before the command has anything to say, so the first read usually
 * finds it.
 */
import { DISCORD_ACK_OUTCOME, discordAckKey } from '@discord-music/shared';

import type { Logger } from '../lib/logger.js';

import { UNKNOWN_INTERACTION } from './interaction-response.js';

/** How often to look while the acknowledgement is still in flight. */
export const DISCORD_ACK_POLL_MS = 25;

/**
 * How long to wait before answering anyway.
 *
 * Longer than any acknowledgement that can still succeed — Discord's window is
 * three seconds — so running out means the outcome was lost (a Redis blip),
 * not that it is still coming. Answering anyway is what the bot did before.
 */
export const DISCORD_ACK_WAIT_MS = 5_000;

export interface DiscordAckDeps {
  readonly get: (key: string) => Promise<string | null>;
  readonly sleep: (ms: number) => Promise<void>;
  /** A timer that can be cleared, so a read that wins leaves nothing pending. */
  readonly timeout: (ms: number) => { promise: Promise<void>; cancel: () => void };
  readonly now: () => number;
}

/** Thrown in place of a response to an interaction Discord refused to acknowledge. */
export class InteractionNotAcknowledgedError extends Error {
  /** Read by `isDeadInteraction`, so callers treat it like Discord's own 10062. */
  readonly code = UNKNOWN_INTERACTION;

  constructor() {
    super('The router could not acknowledge this interaction; it has expired');
    this.name = 'InteractionNotAcknowledgedError';
  }
}

/**
 * Resolves once the acknowledgement landed (or the wait ran out); rejects with
 * {@link InteractionNotAcknowledgedError} when Discord refused it.
 */
export async function waitForDiscordAck(
  interactionId: string,
  deps: DiscordAckDeps,
  logger: Logger,
): Promise<void> {
  const key = discordAckKey(interactionId);
  const deadline = deps.now() + DISCORD_ACK_WAIT_MS;

  for (;;) {
    // A read can hang for far longer than the cap while Redis is out, so it
    // races the time that is left; a read that loses counts as no value.
    const remaining = Math.max(0, deadline - deps.now());
    const timer = deps.timeout(remaining);
    const outcome = await Promise.race([
      deps.get(key).catch(() => null),
      timer.promise.then(() => null),
    ]).finally(timer.cancel);
    // `unknown` (the request failed without saying whether it landed) is
    // answered anyway, the same as the wait running out.
    if (outcome === DISCORD_ACK_OUTCOME.ok || outcome === DISCORD_ACK_OUTCOME.unknown) return;
    if (outcome === DISCORD_ACK_OUTCOME.dead) throw new InteractionNotAcknowledgedError();
    if (deps.now() >= deadline) {
      logger.warn(
        { interactionId, waitedMs: DISCORD_ACK_WAIT_MS },
        'No acknowledgement outcome from the router; answering anyway',
      );
      return;
    }
    await deps.sleep(DISCORD_ACK_POLL_MS);
  }
}
