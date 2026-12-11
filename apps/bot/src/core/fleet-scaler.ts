/**
 * The primary's half of on-demand players: decide which should be running.
 *
 * The primary already allocates every room, so it is the one process that can
 * see the whole fleet: the roster, who is playing where, who has been promised
 * a room, and which servers have invited whom. Each tick it folds that into
 * `planScaling` and publishes the answer to Redis, where the scaler container
 * (`apps/bot/src/scaler.ts`) carries it out. This process never touches Docker.
 *
 * The answer is written with a short expiry. If this process dies, the order
 * lapses and the scaler stands still rather than acting on stale orders.
 */
import {
  FLEET_SCALE_DESIRED_TTL_SECONDS,
  PLAYER_BOT_STALE_MS,
  planScaling,
  type BotPresence,
  type RosterEntry,
  type ScaleDesired,
  type ScaleState,
  type ScalingPlan,
} from '@discord-music/shared';
import type { Logger } from '@discord-music/shared/logger';

/**
 * How long a container may report "running" without publishing presence
 * before it is no longer counted as a spare on its way. A player boots in
 * seconds; one that has not checked in after this is not coming.
 */
export const BOOT_TIMEOUT_MS = 2 * 60_000;

/** How often the primary re-decides, between the nudges that room changes give. */
export const FLEET_SCALER_TICK_MS = 10_000;

export interface FleetScalerDeps {
  readonly managed: ReadonlySet<string>;
  readonly idleStopAfterMs: number;
  readonly listBots: () => Promise<readonly RosterEntry[]>;
  readonly liveBots: () => Promise<readonly BotPresence[]>;
  readonly claimedRooms: () => Promise<ReadonlyMap<string, string>>;
  /** Every server the primary is in: the servers that may need a spare. */
  readonly guildIds: () => readonly string[];
  /** Application ids a server has invited. */
  readonly botsInGuild: (guildId: string) => Promise<ReadonlySet<string>>;
  readonly readState: () => Promise<ScaleState | undefined>;
  readonly writeDesired: (desired: ScaleDesired, ttlSeconds: number) => Promise<void>;
  readonly logger: Logger;
  readonly now: () => number;
}

export class FleetScaler {
  readonly #deps: FleetScalerDeps;
  /** When each bot last held or was promised a room, while its container is up. */
  readonly #lastBusyAt = new Map<string, number>();
  /** When a running container was first seen without presence. */
  readonly #bootingSince = new Map<string, number>();
  /** Containers already reported as stuck booting, so the warning is said once. */
  readonly #warnedStuck = new Set<string>();
  #seeded = false;
  #lastSummary = '';
  #inFlight: Promise<ScalingPlan | undefined> | undefined;

  constructor(deps: FleetScalerDeps) {
    this.#deps = deps;
  }

  /**
   * Decide and publish. Concurrent calls share one run, so a burst of room
   * changes costs one round of reads. Never rejects.
   */
  tick(): Promise<ScalingPlan | undefined> {
    this.#inFlight ??= this.#run()
      .catch((error: unknown) => {
        this.#deps.logger.warn({ err: error }, 'Fleet scaling decision failed');
        return undefined;
      })
      .finally(() => {
        this.#inFlight = undefined;
      });
    return this.#inFlight;
  }

  async #run(): Promise<ScalingPlan> {
    const deps = this.#deps;
    const [roster, presence, claims, state] = await Promise.all([
      deps.listBots(),
      deps.liveBots(),
      deps.claimedRooms(),
      deps.readState(),
    ]);
    const now = deps.now();
    const containers = state?.containers ?? {};

    // A container the scaler reports stopped may leave a presence entry behind
    // for a little while; it is not there to take a room.
    const live = presence.filter(
      (entry) =>
        (entry.sentAt === undefined || now - entry.sentAt <= PLAYER_BOT_STALE_MS) &&
        !(deps.managed.has(entry.botId) && isDown(containers[entry.botId])),
    );
    const liveIds = new Set(live.map((entry) => entry.botId));

    const booting = new Set<string>();
    for (const botId of deps.managed) {
      if (containers[botId] !== 'running' || liveIds.has(botId)) {
        this.#bootingSince.delete(botId);
        continue;
      }
      const since = this.#bootingSince.get(botId) ?? now;
      this.#bootingSince.set(botId, since);
      if (now - since < BOOT_TIMEOUT_MS) {
        booting.add(botId);
      } else if (!this.#warnedStuck.has(botId)) {
        this.#warnedStuck.add(botId);
        deps.logger.warn({ botId }, 'Player container is running but never checked in');
      }
    }
    for (const botId of this.#warnedStuck) {
      if (!this.#bootingSince.has(botId)) this.#warnedStuck.delete(botId);
    }

    const claimed = new Set(claims.keys());
    this.#recordBusy(live, claimed, containers, now);

    const guilds = new Map<string, ReadonlySet<string>>();
    await Promise.all(
      deps.guildIds().map(async (guildId) => {
        guilds.set(guildId, await deps.botsInGuild(guildId));
      }),
    );

    const plan = planScaling({
      roster,
      managed: deps.managed,
      presence: live,
      booting,
      claimed,
      guilds,
      lastBusyAt: this.#lastBusyAt,
      now,
      idleStopAfterMs: deps.idleStopAfterMs,
    });

    await deps.writeDesired({ running: plan.running, at: now }, FLEET_SCALE_DESIRED_TTL_SECONDS);
    this.#logChange(plan);
    return plan;
  }

  /**
   * Keep `lastBusyAt` current.
   *
   * On this process's first run every managed bot already up is treated as
   * having just played: after a primary restart nobody remembers which bot
   * left voice a minute ago, and stopping one early is worse than keeping one
   * a few minutes longer.
   */
  #recordBusy(
    live: readonly BotPresence[],
    claimed: ReadonlySet<string>,
    containers: Readonly<Record<string, string>>,
    now: number,
  ): void {
    for (const entry of live) {
      if (entry.rooms.length > 0 || claimed.has(entry.botId)) {
        this.#lastBusyAt.set(entry.botId, now);
      } else if (!this.#seeded && this.#deps.managed.has(entry.botId)) {
        this.#lastBusyAt.set(entry.botId, now);
      }
    }
    for (const botId of claimed) this.#lastBusyAt.set(botId, now);
    this.#seeded = true;

    // A container that went down starts its next life as never having played.
    for (const botId of [...this.#lastBusyAt.keys()]) {
      if (isDown(containers[botId])) this.#lastBusyAt.delete(botId);
    }
  }

  #logChange(plan: ScalingPlan): void {
    const summary = JSON.stringify([plan.running, plan.start, plan.stop]);
    if (summary === this.#lastSummary) return;
    this.#lastSummary = summary;
    this.#deps.logger.info(
      {
        running: plan.running,
        start: plan.start,
        stop: plan.stop,
        reasons: Object.fromEntries(plan.reasons),
      },
      'Player scaling changed',
    );
  }
}

function isDown(status: string | undefined): boolean {
  return status === 'stopped' || status === 'missing';
}

/**
 * Whether a player that this server has invited is being started for it.
 *
 * True when the published order wants a managed bot running that has not
 * checked in yet, and the server has invited that bot. The command router uses
 * it to tell "every player is busy" from "the next player is a few seconds
 * away", and waits in the second case instead of refusing.
 */
export function isSpareOnTheWay(input: {
  readonly desired: ScaleDesired | undefined;
  readonly presence: readonly BotPresence[];
  readonly roster: readonly RosterEntry[];
  /** Application ids this server has invited. */
  readonly invited: ReadonlySet<string>;
  readonly now: number;
}): boolean {
  if (input.desired === undefined) return false;
  const live = new Set(
    input.presence
      .filter(
        (entry) => entry.sentAt === undefined || input.now - entry.sentAt <= PLAYER_BOT_STALE_MS,
      )
      .map((entry) => entry.botId),
  );
  const clientIds = new Map(input.roster.map((entry) => [entry.botId, entry.clientId]));
  return input.desired.running.some((botId) => {
    const clientId = clientIds.get(botId);
    return !live.has(botId) && clientId !== undefined && input.invited.has(clientId);
  });
}
