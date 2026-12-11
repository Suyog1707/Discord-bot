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

/**
 * How long a "this stopped player is not in that server" answer is trusted
 * before Discord is asked again. Someone may add the player at any moment,
 * but asking on every tick would be one API call per player per server every
 * ten seconds for an answer that rarely changes.
 */
export const INVITE_RECHECK_MS = 10 * 60_000;

/**
 * Lookups per tick for servers that still have a free bot.
 *
 * Those servers do not need the answer to plan, but the dashboard does: it
 * shows a stopped player as "not added" until something records it. A small
 * budget keeps the record right without a burst of API calls at startup.
 */
export const BACKGROUND_LOOKUPS_PER_TICK = 2;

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
  /**
   * Ask Discord whether a bot is a member of a server: true or false, or
   * undefined when Discord could not say. Needed for stopped players, which
   * record the servers they are in only while running, so a player added to
   * a server while stopped is otherwise never known to be there.
   */
  readonly isMember?: (guildId: string, clientId: string) => Promise<boolean | undefined>;
  /** Remember that a server has a player, so allocation offers it there too. */
  readonly recordInvited?: (guildId: string, clientId: string) => Promise<void>;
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
  /** When Discord last said a stopped player is not in a server, by `guild:client`. */
  readonly #notMemberAt = new Map<string, number>();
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
    await this.#discoverInvited({ roster, live, booting, claimed, guilds, now });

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

  /**
   * Find stopped players that were added to a server while they were down.
   *
   * A server that has run out of free bots is checked at once, because a
   * found player changes the plan there. Every other server is checked a few
   * lookups per tick, so the dashboard learns about the player too. Only
   * managed players not already known to be in the server are asked about. A
   * "no" is trusted for {@link INVITE_RECHECK_MS}; a "yes" is recorded and so
   * never asked again. Found players join `guilds` for this decision.
   */
  async #discoverInvited(input: {
    readonly roster: readonly RosterEntry[];
    readonly live: readonly BotPresence[];
    readonly booting: ReadonlySet<string>;
    readonly claimed: ReadonlySet<string>;
    readonly guilds: Map<string, ReadonlySet<string>>;
    readonly now: number;
  }): Promise<void> {
    const deps = this.#deps;
    const isMember = deps.isMember;
    if (isMember === undefined) return;
    const { roster, live, booting, claimed, guilds, now } = input;
    const clientIdOf = new Map(roster.map((entry) => [entry.botId, entry.clientId]));
    const up = new Set([...live.map((entry) => entry.botId), ...booting]);

    for (const [key, at] of this.#notMemberAt) {
      if (now - at >= INVITE_RECHECK_MS) this.#notMemberAt.delete(key);
    }

    const hasFree = (guildId: string, invited: ReadonlySet<string>): boolean => {
      const busyHere = new Set(
        live
          .filter((entry) => entry.rooms.some((room) => room.guildId === guildId))
          .map((entry) => entry.botId),
      );
      return roster.some(
        (entry) =>
          invited.has(entry.clientId) &&
          up.has(entry.botId) &&
          !busyHere.has(entry.botId) &&
          !claimed.has(entry.botId),
      );
    };

    // Full servers first and without a budget; the rest share a small one.
    const order = [...guilds].map(([guildId, invited]) => ({
      guildId,
      invited,
      urgent: !hasFree(guildId, invited),
    }));
    order.sort((a, b) => Number(b.urgent) - Number(a.urgent));
    let budget = BACKGROUND_LOOKUPS_PER_TICK;

    for (const { guildId, invited, urgent } of order) {
      const found = new Set(invited);
      for (const botId of deps.managed) {
        const clientId = clientIdOf.get(botId);
        if (clientId === undefined || invited.has(clientId)) continue;
        const key = `${guildId}:${clientId}`;
        if (this.#notMemberAt.has(key)) continue;
        if (!urgent) {
          if (budget <= 0) return;
          budget -= 1;
        }

        const member = await isMember(guildId, clientId).catch(() => undefined);
        // An unanswered lookup waits as long as a "no" in the background, so
        // an outage costs one call per player and server, not one per tick.
        if (member === false || (member === undefined && !urgent)) {
          this.#notMemberAt.set(key, now);
        }
        if (member !== true) continue;
        found.add(clientId);
        deps.logger.info({ guildId, botId }, 'Found a stopped player added to a server');
        await deps.recordInvited?.(guildId, clientId).catch((error: unknown) => {
          deps.logger.warn({ err: error, guildId, botId }, 'Could not record a found player');
        });
      }
      if (found.size > invited.size) guilds.set(guildId, found);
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
