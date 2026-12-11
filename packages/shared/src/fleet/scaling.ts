/**
 * Which player containers should be running right now.
 *
 * Seven bots running around the clock cost seven Node processes even when
 * nobody is listening. Most of the time a few are enough, so the rest are
 * started only when they are about to be needed and stopped again after.
 *
 * The rule, which is the whole of the feature that is not plumbing:
 *
 *   - Bots outside `managed` (main, player-2, player-3) are never touched.
 *   - A bot holding or promised a room anywhere stays up.
 *   - Every server keeps exactly one *free* bot ready, so `/play` never waits
 *     for a container to boot. A bot playing in server A is still free in
 *     server B, so "free" is per server. Each server's spare is the first bot
 *     in roster order that is running, invited there and idle there. When no
 *     running bot qualifies, the first invited one that is stopped is started.
 *   - A managed bot nobody needs is stopped: straight away if it has not
 *     held a room since it started, or after `idleStopAfterMs` if it has, so a
 *     bot that just left voice is still there if somebody calls again.
 *
 * Pure, like `allocateBot`: a table in a test rather than a scenario to
 * reproduce on a server.
 */
import { REDIS_NAMESPACE, redisKey } from '../constants/index.js';

import type { BotPresence, RosterEntry } from './index.js';

export interface ScalingInput {
  /** Every identity, in the order allocation hands them out. */
  readonly roster: readonly RosterEntry[];
  /** Bot ids this system may start and stop. Everything else is left alone. */
  readonly managed: ReadonlySet<string>;
  /** Live, fresh presence entries. */
  readonly presence: readonly BotPresence[];
  /**
   * Managed bots whose container is running but which have not published
   * presence yet: booting. Counted as running and free, so a spare that is on
   * its way is not started twice.
   */
  readonly booting: ReadonlySet<string>;
  /** Bots promised a room that they have not joined yet, by bot id. */
  readonly claimed: ReadonlySet<string>;
  /** Servers to keep a spare for, each with the application ids invited there. */
  readonly guilds: ReadonlyMap<string, ReadonlySet<string>>;
  /**
   * When each bot last held or was promised a room. Absent means it has not
   * since its container started.
   */
  readonly lastBusyAt: ReadonlyMap<string, number>;
  readonly now: number;
  readonly idleStopAfterMs: number;
}

export interface ScalingPlan {
  /** Managed bots that should be running, whether or not they are now. */
  readonly running: readonly string[];
  /** Managed bots to start: wanted and not running. */
  readonly start: readonly string[];
  /** Managed bots to stop: running and not wanted. */
  readonly stop: readonly string[];
  /** Why each managed bot that should run is wanted, for the log. */
  readonly reasons: ReadonlyMap<string, string>;
}

export function planScaling(input: ScalingInput): ScalingPlan {
  const live = new Map(input.presence.map((entry) => [entry.botId, entry]));
  const isUp = (botId: string): boolean => live.has(botId) || input.booting.has(botId);
  const reasons = new Map<string, string>();
  const want = (botId: string, reason: string): void => {
    if (input.managed.has(botId) && !reasons.has(botId)) reasons.set(botId, reason);
  };

  // 1. Busy anywhere: keep it.
  for (const entry of input.presence) {
    if (entry.rooms.length > 0) want(entry.botId, 'playing');
  }
  for (const botId of input.claimed) want(botId, 'joining a room');

  // 2. One free bot per server. A claim does not say which server it is for,
  //    so a claimed bot is treated as busy in all of them; at worst that keeps
  //    one extra spare up for the few seconds a join takes.
  const freeIn = (botId: string, guildId: string): boolean => {
    if (input.claimed.has(botId)) return false;
    const entry = live.get(botId);
    if (entry === undefined) return input.booting.has(botId);
    return !entry.rooms.some((room) => room.guildId === guildId);
  };

  for (const [guildId, invited] of input.guilds) {
    const here = input.roster.filter((bot) => invited.has(bot.clientId));
    const spare =
      here.find((bot) => isUp(bot.botId) && freeIn(bot.botId, guildId)) ??
      here.find((bot) => !isUp(bot.botId) && input.managed.has(bot.botId));
    if (spare !== undefined) want(spare.botId, `spare for server ${guildId}`);
  }

  // 3. Everything else that is managed and up is a candidate to stop.
  const running: string[] = [];
  const start: string[] = [];
  const stop: string[] = [];
  for (const bot of input.roster) {
    if (!input.managed.has(bot.botId)) continue;
    const up = isUp(bot.botId);

    if (reasons.has(bot.botId)) {
      running.push(bot.botId);
      if (!up) start.push(bot.botId);
      continue;
    }
    if (!up) continue;

    const lastBusy = input.lastBusyAt.get(bot.botId);
    if (lastBusy !== undefined && input.now - lastBusy < input.idleStopAfterMs) {
      // Just left voice: stays a little in case somebody calls again.
      running.push(bot.botId);
      reasons.set(bot.botId, 'recently played');
      continue;
    }
    stop.push(bot.botId);
  }

  return { running, start, stop, reasons };
}

/* ------------------------------------------------------------- the wire */

/**
 * The primary decides and the scaler acts; they meet in two Redis keys.
 *
 * `desired` is written by the primary with a short expiry. If the primary
 * stops writing it, the key lapses and the scaler does nothing at all — it
 * never stops a bot on stale orders. `state` is the scaler's report of what
 * Docker says, so the primary can tell a booting spare from a stopped one.
 */
export function fleetScaleDesiredKey(): string {
  return redisKey(REDIS_NAMESPACE.PLAYER, 'scale', 'desired');
}

export function fleetScaleStateKey(): string {
  return redisKey(REDIS_NAMESPACE.PLAYER, 'scale', 'state');
}

/** Several primary ticks, so one slow write does not make the scaler pause. */
export const FLEET_SCALE_DESIRED_TTL_SECONDS = 60;
export const FLEET_SCALE_STATE_TTL_SECONDS = 60;

export interface ScaleDesired {
  /** Managed bot ids that should be running. Every other managed bot should not. */
  readonly running: readonly string[];
  readonly at: number;
}

export type ContainerStatus = 'running' | 'stopped' | 'missing';

export interface ScaleState {
  readonly containers: Readonly<Record<string, ContainerStatus>>;
  readonly at: number;
}

/** The container a bot label runs in, as named in docker-compose.yml. */
export function containerNameFor(botId: string): string {
  return `dmp-bot-${botId}`;
}

function parseJson(raw: string | null): Record<string, unknown> | undefined {
  if (raw === null) return undefined;
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === 'object' && value !== null
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export function parseScaleDesired(raw: string | null): ScaleDesired | undefined {
  const value = parseJson(raw);
  if (value === undefined || typeof value.at !== 'number' || !Array.isArray(value.running)) {
    return undefined;
  }
  const running = value.running.filter((id): id is string => typeof id === 'string');
  return { running, at: value.at };
}

export function parseScaleState(raw: string | null): ScaleState | undefined {
  const value = parseJson(raw);
  if (value === undefined || typeof value.at !== 'number') return undefined;
  const containers: Record<string, ContainerStatus> = {};
  if (typeof value.containers === 'object' && value.containers !== null) {
    for (const [botId, status] of Object.entries(value.containers as Record<string, unknown>)) {
      if (status === 'running' || status === 'stopped' || status === 'missing') {
        containers[botId] = status;
      }
    }
  }
  return { containers, at: value.at };
}
