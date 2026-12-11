/**
 * Compare the primary's order with what Docker reports, and pick what to do.
 *
 * At most one start and one stop per tick, so a confused order can never
 * swing the whole fleet at once. Three rules keep it safe:
 *
 *   - No order, no action. The order expires when the primary stops writing
 *     it, and an expired order is not a reason to stop anything.
 *   - A bot that is playing or has been promised a room is never stopped, even
 *     if the order says so. Checked here against Redis directly, not taken on
 *     the primary's word.
 *   - A start that failed is not retried for a while, so a broken container
 *     does not get hammered every few seconds.
 */
import type { ContainerStatus, ScaleDesired } from '@discord-music/shared';

/** How long to leave a container that failed to start before trying again. */
export const START_RETRY_AFTER_MS = 2 * 60_000;

export interface ReconcileInput {
  /** Managed bot ids, in roster order. */
  readonly managed: readonly string[];
  readonly desired: ScaleDesired | undefined;
  readonly statuses: ReadonlyMap<string, ContainerStatus>;
  /** Bots holding or promised a room, read from Redis by the scaler itself. */
  readonly busy: ReadonlySet<string>;
  /** When a start last failed, per bot. */
  readonly failedStartAt: ReadonlyMap<string, number>;
  readonly now: number;
}

export interface ReconcileActions {
  readonly start: string | undefined;
  readonly stop: string | undefined;
  /** Bots wanted but whose container does not exist: compose never created it. */
  readonly missing: readonly string[];
}

export function reconcile(input: ReconcileInput): ReconcileActions {
  const none: ReconcileActions = { start: undefined, stop: undefined, missing: [] };
  if (input.desired === undefined) return none;

  const wanted = new Set(input.desired.running);
  const missing = input.managed.filter(
    (botId) => wanted.has(botId) && input.statuses.get(botId) === 'missing',
  );

  const start = input.managed.find((botId) => {
    if (!wanted.has(botId) || input.statuses.get(botId) !== 'stopped') return false;
    const failedAt = input.failedStartAt.get(botId);
    return failedAt === undefined || input.now - failedAt >= START_RETRY_AFTER_MS;
  });

  // Highest first, so the fleet shrinks from the end of the roster.
  const stop = [...input.managed]
    .reverse()
    .find(
      (botId) =>
        !wanted.has(botId) && input.statuses.get(botId) === 'running' && !input.busy.has(botId),
    );

  return { start, stop, missing };
}
