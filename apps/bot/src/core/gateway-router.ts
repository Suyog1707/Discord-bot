/**
 * Routing on the primary's own gateway.
 *
 * With Discord's Interactions Endpoint URL cleared, every slash command
 * arrives on main's websocket within milliseconds, instead of through Vercel
 * and a Tailscale Funnel relay that measured 2.8–40 s and blew Discord's
 * three-second window. Main then does what the web router does
 * (apps/web/src/lib/interactions/route-command.ts): say "thinking…" at once,
 * pick the bot for the caller's voice channel, and put the command on that
 * bot's Redis queue.
 *
 * Main's own queue is no exception. A command main is going to run itself
 * still goes through it, so there is exactly one execution path for a routed
 * command — `InteractionSubscriber` rehydrates, marks it routed and
 * dispatches — whoever runs it. The alternative, running inline when main wins
 * the pick, would be a second path that has to be kept identical by hand.
 *
 * Anything this cannot route runs locally, as it did before routing existed:
 * no Redis, no captured payload, an unknown command, a DM. That degrades to
 * single-room play rather than to nothing.
 *
 * The decision is `routeInteraction`, which is pure and shared with the web
 * router. Everything here is the I/O around it, with the I/O injected so the
 * ordering guarantees can be tested without Discord or Redis.
 */
import {
  componentOwnerOf,
  DISCORD_ACK_OUTCOME,
  DISCORD_ACK_TTL_SECONDS,
  discordAckKey,
  type DiscordAckOutcome,
  fleetScaleDesiredKey,
  parseScaleDesired,
  encodeInteractionEnvelope,
  IMMEDIATE_RESPONSE_DEADLINE_MS,
  interactionAckKey,
  routeInteraction,
  type BotPresence,
  type FleetView,
  type RoutingDecision,
} from '@discord-music/shared';
import {
  claimAndHandOver,
  handOver,
  readBotIds,
  readLiveBots,
  type Redis,
} from '@discord-music/shared/redis';
import {
  MessageFlags,
  type ChatInputCommandInteraction,
  type MessageComponentInteraction,
} from 'discord.js';

import { getEnv } from '../config/env.js';
import type { Logger } from '../lib/logger.js';

import type { BotClient } from './bot-client.js';
import { resolveDeferral, subcommandOf } from './command.js';
import { dispatchChatInputCommand } from './dispatch-command.js';
import { isSpareOnTheWay } from './fleet-scaler.js';
import {
  FleetUnavailableError,
  fleetFromRoster,
  readGatewayFleet,
  type FleetSnapshot,
} from './gateway-fleet.js';
import { acknowledge, isDeadInteraction } from './interaction-response.js';

/**
 * When to look for the pickup acknowledgement, measured from the hand-over.
 *
 * Bounded on purpose, and identical to the web router's: this is two reads,
 * not a poll. The bot writes its ack before doing any work, so it appears
 * within milliseconds; the second read covers a container that was
 * mid-restart when the work arrived.
 */
export const PICKUP_CHECKS_MS = [400, 900] as const;

/**
 * The oldest a command may be and still be handed over before its
 * acknowledgement lands.
 *
 * Discord allows three seconds. Delivery from Discord to this VPS measured
 * ~0.5 s, so this leaves the normal case overlapping while anything already
 * running late waits for a confirmed acknowledgement, as before.
 */
export const OVERLAP_MAX_AGE_MS = 2_000;

/**
 * The oldest an interaction may be and still be answered "immediately".
 *
 * An immediate command is not acknowledged by main: the owning bot has until
 * `createdTimestamp + IMMEDIATE_RESPONSE_DEADLINE_MS` to answer, else it
 * defers. Production delivery age is ~0.3–0.5 s, so anything already older
 * than this is too close to that deadline to be worth the gamble and takes
 * today's path — defer first, answer later.
 */
/**
 * The least an immediate-mode pickup check waits, however little of the
 * deadline is left: a late hand-over must not make main's check near-instant,
 * before the bot has had any chance to write its acknowledgement.
 */
export const PICKUP_CHECK_MIN_WAIT_MS = 150;

export const IMMEDIATE_MAX_AGE_MS = 800;

/**
 * How long `/play` may wait for a player that is still booting (player
 * scaling), and how often it looks. A player boots in seconds; this is the
 * ceiling, after which the caller gets the usual "every player is busy".
 */
export const SPARE_WAIT_MS = 30_000;
export const SPARE_POLL_MS = 1_500;

/** Everything with a side effect, so a test can drive the router without any. */
export interface GatewayRouterDeps {
  readonly readFleet: (
    redis: Redis,
    guildId: string,
    voiceChannelId: string | null,
  ) => Promise<FleetSnapshot>;
  readonly fleetFromDatabase: (
    guildId: string,
    presence: readonly BotPresence[],
  ) => Promise<FleetView>;
  readonly readBotIds: (redis: Redis) => Promise<readonly string[]>;
  readonly claimAndHandOver: typeof claimAndHandOver;
  readonly handOver: typeof handOver;
  readonly reclaimGraceMs: number;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  /** Re-decide which players should run, now. A no-op unless scaling is on. */
  readonly nudgeScaling: () => Promise<void>;
  /** Whether a player this server has invited is booting to serve it. */
  readonly spareOnTheWay: (redis: Redis, guildId: string) => Promise<boolean>;
}

export function gatewayRouterDeps(client: BotClient): GatewayRouterDeps {
  const roster = client.services.guilds;
  return {
    readFleet: (redis, guildId, voiceChannelId) =>
      readGatewayFleet(redis, roster, guildId, voiceChannelId),
    fleetFromDatabase: (guildId, presence) => fleetFromRoster(roster, guildId, presence),
    readBotIds,
    claimAndHandOver,
    handOver,
    reclaimGraceMs: getEnv().ROOM_RECLAIM_GRACE_MS,
    sleep: (ms) =>
      new Promise((resolve) => {
        setTimeout(resolve, ms);
      }),
    now: Date.now,
    nudgeScaling: () => client.nudgeScaling(),
    spareOnTheWay: async (redis, guildId) => {
      if (!getEnv().SCALER_ENABLED) return false;
      const desired = parseScaleDesired(await redis.get(fleetScaleDesiredKey()));
      if (desired === undefined || desired.running.length === 0) return false;
      const [presence, bots, invited] = await Promise.all([
        readLiveBots(redis),
        roster.listBots(),
        roster.botsInGuild(guildId),
      ]);
      return isSpareOnTheWay({ desired, presence, roster: bots, invited, now: Date.now() });
    },
  };
}

/** Redis, but only when it can be used right now. */
function readyRedis(client: BotClient): Redis | undefined {
  const redis = client.redis;
  return redis?.status === 'ready' ? redis : undefined;
}

/**
 * Acknowledge, decide, hand over — or run it here when it cannot be routed.
 *
 * Never throws once the interaction is acknowledged. By then the user has a
 * placeholder on screen, so every failure has to end in something they can
 * read; an exception escaping would leave that placeholder to time out.
 */
export async function routeGatewayCommand(
  client: BotClient,
  interaction: ChatInputCommandInteraction,
  logger: Logger,
  deps?: GatewayRouterDeps,
): Promise<void> {
  if (client.identity.role !== 'primary') {
    await dispatchChatInputCommand(client, interaction, logger);
    return;
  }

  // Always taken, even when it will not be used, so nothing can leak.
  const raw = client.rawInteractions.take(interaction.id);

  const command = client.commands.get(interaction.commandName);
  const { guildId, guild } = interaction;
  if (command === undefined || guildId === null || guild === null) {
    await dispatchChatInputCommand(client, interaction, logger);
    return;
  }

  const redis = readyRedis(client);
  // The subscriber check is here, before the acknowledgement, the claim and
  // every hand-over, so nothing is ever pushed to main's own queue when
  // nothing is reading it. Running locally is the single-room fallback.
  if (redis === undefined || raw === undefined || !client.interactionSubscriberRunning) {
    let reason = 'subscriber-not-running';
    if (redis === undefined) reason = 'redis-unavailable';
    else if (raw === undefined) reason = 'no-raw-payload';
    logger.warn(
      {
        commandName: interaction.commandName,
        reason,
      },
      'Cannot route over the gateway; running the command locally',
    );
    await dispatchChatInputCommand(client, interaction, logger);
    return;
  }

  /**
   * Acknowledge before any I/O at all — sent first, but not waited for.
   *
   * The three-second window is the thing being protected, so the
   * acknowledgement still goes out before anything else here touches Redis.
   * Waiting for its reply, though, put a full Discord round trip (~340 ms from
   * this VPS) in front of every command. A fresh command is therefore routed
   * while the acknowledgement is still on the wire: the bot starts joining
   * voice and searching at once, and holds its own replies until the outcome
   * lands in Redis (`discordAckKey`, `ackPending` on the envelope).
   *
   * An old one is not. An acknowledgement only fails when the interaction is
   * about to expire, and a command handed over before that is known would
   * play music for somebody who was just told the bot did not respond.
   */
  const router = deps ?? gatewayRouterDeps(client);
  const deferral = resolveDeferral(command.deferral, subcommandOf(interaction));
  // Immediate: main sends nothing and the owning bot's first response is the
  // initial callback. Only for a command that opted in and a fresh interaction.
  const immediate =
    command.respond === 'immediate' &&
    router.now() - interaction.createdTimestamp < IMMEDIATE_MAX_AGE_MS;
  let ackMs: number | undefined;
  // `dead` stops everything. `unknown` (the request threw, so the
  // acknowledgement may have landed) carries on: a reply that then fails is
  // logged, which beats leaving the caller with no answer at all.
  const acking: Promise<DiscordAckOutcome> = immediate
    ? Promise.resolve(DISCORD_ACK_OUTCOME.ok)
    : acknowledge(interaction, deferral, logger).then(
        (alive) => {
          ackMs = router.now() - interaction.createdTimestamp;
          return alive ? DISCORD_ACK_OUTCOME.ok : DISCORD_ACK_OUTCOME.dead;
        },
        (error: unknown) => {
          logger.error(
            { err: error, commandName: interaction.commandName },
            'Acknowledgement failed',
          );
          return DISCORD_ACK_OUTCOME.unknown;
        },
      );

  const overlap = !immediate && router.now() - interaction.createdTimestamp < OVERLAP_MAX_AGE_MS;
  // Only a bot that was handed the command early reads the outcome.
  if (immediate) {
    // Nothing to record: the bot owns the initial response (`respondBy`).
  } else if (overlap) {
    void acking.then((outcome) =>
      redis
        .set(discordAckKey(interaction.id), outcome, 'EX', DISCORD_ACK_TTL_SECONDS)
        .catch((error: unknown) => {
          logger.warn({ err: error }, 'Could not record the acknowledgement outcome');
        }),
    );
  } else if ((await acking) === DISCORD_ACK_OUTCOME.dead) {
    return;
  }

  /**
   * Answer the caller from main. Deferred: edit the placeholder, once it exists
   * (or may well exist). Immediate: nothing was sent, so this is the initial
   * callback — and the bot may be answering too, so a 40060 is expected.
   */
  const replyOnceAcked = async (content: string): Promise<void> => {
    if (immediate) {
      await replyInitially(interaction, content, deferral, logger);
      return;
    }
    if ((await acking) !== DISCORD_ACK_OUTCOME.dead) await reply(interaction, content, logger);
  };

  const commandName = interaction.commandName;
  try {
    // Main's own voice-state cache: no REST call, which is what the web
    // router has to pay for.
    const voiceChannelId = guild.voiceStates.cache.get(interaction.user.id)?.channelId ?? null;

    const snapshot = await router.readFleet(redis, guildId, voiceChannelId);
    const decide = (fleet: FleetView): RoutingDecision =>
      routeInteraction({
        guildId,
        voiceChannelId,
        ownerBotId: snapshot.ownerBotId,
        fleet,
        now: router.now(),
        reclaimGraceMs: router.reclaimGraceMs,
      });
    let decision = decide(snapshot.fleet);

    // A refusal gets a second look with the full roster, for the same reason
    // as on the web router: only the roster can name a stopped player to
    // invite, and refusals are rare enough to afford the query. Only the
    // wording is taken from it.
    if (decision.kind === 'reply' && voiceChannelId !== null) {
      const fuller = decide(await router.fleetFromDatabase(guildId, snapshot.presence));
      if (fuller.kind === 'reply') decision = fuller;
    }

    /**
     * Every bot here is busy, but player scaling is booting one for this
     * server: wait for it rather than refuse. Happens when two `/play`s use
     * up the ready spare within seconds of each other. Only for a deferred
     * reply — an immediate one has no placeholder to hold the caller on.
     */
    if (decision.kind === 'reply' && voiceChannelId !== null && !immediate) {
      decision = await waitForSpare(router, redis, guildId, voiceChannelId, decision, logger);
    }

    if (decision.kind === 'reply') {
      logger.info({ commandName, guildId, reason: 'refused' }, 'Command answered by the router');
      await replyOnceAcked(decision.message);
      return;
    }

    const envelope = encodeInteractionEnvelope({
      payload: raw,
      deferral,
      voiceChannelId: decision.voiceChannelId,
      routedAt: router.now(),
      ...(overlap ? { ackPending: true } : {}),
      ...(immediate
        ? { respondBy: interaction.createdTimestamp + IMMEDIATE_RESPONSE_DEADLINE_MS }
        : {}),
    });

    // Reserve the bot and hand over in one round trip when the decision
    // promised a room. A lost race is followed rather than retried: whoever
    // won is the right answer for this channel too.
    let botId = decision.botId;
    if (decision.claims && decision.voiceChannelId !== null) {
      // A bot is being promised a room: start the next spare now, not at the
      // next scaling tick.
      void router.nudgeScaling().catch(() => undefined);
      const claim = await router.claimAndHandOver(redis, {
        botId,
        guildId,
        voiceChannelId: decision.voiceChannelId,
        envelope,
      });
      if (claim.kind === 'lost') {
        if (claim.holder === null) {
          logger.info({ commandName, guildId, botId }, 'Lost the race for a player');
          await replyOnceAcked(
            'Every player is busy in another channel right now. Try again shortly.',
          );
          return;
        }
        botId = claim.holder;
        await router.handOver(redis, botId, envelope);
      }
    } else {
      await router.handOver(redis, botId, envelope);
    }

    const handOverMs = router.now() - interaction.createdTimestamp;
    // Main's own bookkeeping from here on; the bot is already working.
    const outcome = await acking;
    logger.info(
      {
        commandName,
        guildId,
        voiceChannelId: decision.voiceChannelId,
        botId,
        reason: decision.reason,
        via: 'gateway',
        ackMs,
        handOverMs,
        ackOverlapped: overlap,
        respond: immediate ? 'immediate' : 'deferred',
      },
      'Command routed',
    );
    if (outcome === DISCORD_ACK_OUTCOME.dead) {
      logger.warn(
        { commandName, guildId, botId, interactionId: interaction.id },
        'Acknowledgement failed after the hand-over; the bot will not reply',
      );
      return;
    }

    await confirmPickup(
      redis,
      interaction,
      botId,
      router,
      logger,
      immediate ? deferral : undefined,
    );
  } catch (error) {
    const unavailable = error instanceof FleetUnavailableError;
    logger.error({ err: error, commandName, unavailable }, 'Routing failed');
    await replyOnceAcked(
      unavailable
        ? "The bot's control channel is unavailable right now. Try again shortly."
        : 'Something went wrong routing that command. Try again shortly.',
    );
  }
}

/**
 * Make sure somebody actually took the work.
 *
 * The placeholder is already on screen, so a bot that never picks up leaves a
 * spinner nothing will finish. Same two reads as the web router. In immediate
 * mode there is no placeholder, but nobody answering is just as bad, and the
 * apology is the initial callback (`immediateVisibility` is set).
 */
/**
 * Poll the fleet until a booting player can take the room, or give up.
 *
 * Returns the first decision that dispatches, or the original refusal when no
 * spare is on its way or it did not arrive within {@link SPARE_WAIT_MS}.
 */
async function waitForSpare(
  router: GatewayRouterDeps,
  redis: Redis,
  guildId: string,
  voiceChannelId: string,
  refusal: RoutingDecision,
  logger: Logger,
): Promise<RoutingDecision> {
  // Let the scaling decision catch up with the claim that used the last spare.
  await router.nudgeScaling().catch(() => undefined);
  const startedAt = router.now();
  let decision = refusal;

  while (decision.kind === 'reply' && router.now() - startedAt < SPARE_WAIT_MS) {
    const coming = await router.spareOnTheWay(redis, guildId).catch(() => false);
    if (!coming) break;
    await router.sleep(SPARE_POLL_MS);
    const snapshot = await router.readFleet(redis, guildId, voiceChannelId);
    decision = routeInteraction({
      guildId,
      voiceChannelId,
      ownerBotId: snapshot.ownerBotId,
      fleet: snapshot.fleet,
      now: router.now(),
      reclaimGraceMs: router.reclaimGraceMs,
    });
  }

  if (router.now() > startedAt) {
    logger.info(
      { guildId, waitedMs: router.now() - startedAt, found: decision.kind === 'dispatch' },
      'Waited for a player to start',
    );
  }
  return decision;
}

async function confirmPickup(
  redis: Redis,
  interaction: ChatInputCommandInteraction,
  botId: string,
  router: GatewayRouterDeps,
  logger: Logger,
  immediateVisibility?: 'public' | 'ephemeral',
): Promise<void> {
  const key = interactionAckKey(interaction.id);
  // With no placeholder behind it, main's answer is only possible inside
  // Discord's window, so the checks are squeezed to finish by the deadline.
  const deadline = interaction.createdTimestamp + IMMEDIATE_RESPONSE_DEADLINE_MS;
  for (const delayMs of PICKUP_CHECKS_MS) {
    const wait =
      immediateVisibility === undefined
        ? delayMs
        : Math.max(PICKUP_CHECK_MIN_WAIT_MS, Math.min(delayMs, deadline - router.now()));
    await router.sleep(wait);
    const picked = await redis.get(key).catch(() => 'unknown');
    if (picked !== null) return;
    if (immediateVisibility !== undefined && router.now() >= deadline) break;
  }

  logger.error({ botId, interactionId: interaction.id }, 'Nobody picked that up');
  const message = `**${botId}** did not respond. Try again in a moment.`;
  if (immediateVisibility === undefined) await reply(interaction, message, logger);
  else await replyInitially(interaction, message, immediateVisibility, logger);
}

/**
 * Answer an immediate command from main: the INITIAL callback. Never throws.
 *
 * Main and the owning bot can both end up answering (a late pickup racing the
 * "did not respond" check, or a failure after the hand-over). Exactly one
 * initial response wins at Discord; the loser gets 40060 and only logs.
 * Visibility is what the deferral mode would have given.
 */
async function replyInitially(
  interaction: ChatInputCommandInteraction,
  content: string,
  visibility: 'public' | 'ephemeral',
  logger: Logger,
): Promise<void> {
  try {
    await interaction.reply({
      content,
      flags: visibility === 'ephemeral' ? MessageFlags.Ephemeral : undefined,
    });
  } catch (error) {
    if (isDeadInteraction(error)) {
      logger.warn(
        { interactionId: interaction.id, discordCode: (error as { code?: unknown }).code },
        'Someone else answered, or the interaction expired; main reply dropped',
      );
      return;
    }
    logger.error({ err: error, interactionId: interaction.id }, 'Could not reply to the command');
  }
}

/**
 * Edit the placeholder. Never throws.
 *
 * No flags: the deferral already fixed the visibility, and it cannot be
 * changed now.
 */
async function reply(
  interaction: ChatInputCommandInteraction,
  content: string,
  logger: Logger,
): Promise<void> {
  try {
    await interaction.editReply({ content });
  } catch (error) {
    logger.error({ err: error, interactionId: interaction.id }, 'Could not edit the placeholder');
  }
}

/**
 * Send a button to the bot whose message it is on.
 *
 * Only components carrying another bot's tag are taken (`/spotify` and the
 * like, whose collectors live in that bot's process). Everything else —
 * including the controller's own buttons — is left to local handling, as
 * before. Returns whether the interaction was taken.
 */
export async function routeGatewayComponent(
  client: BotClient,
  interaction: MessageComponentInteraction,
  logger: Logger,
  deps?: GatewayRouterDeps,
): Promise<boolean> {
  if (client.identity.role !== 'primary') return false;

  const raw = client.rawInteractions.take(interaction.id);

  // A routed click that the subscriber re-emits here arrives already
  // deferred. Routing it again would bounce it between queues forever.
  if (interaction.deferred || interaction.replied) return false;

  const tag = componentOwnerOf(interaction.customId);
  if (tag === null || tag === client.identity.label) return false;

  const redis = readyRedis(client);
  if (raw === undefined || redis === undefined) {
    logger.warn(
      { customId: interaction.customId, owner: tag },
      'Component could not be routed; handling it locally',
    );
    return false;
  }

  try {
    await interaction.deferUpdate();
  } catch (error) {
    if (isDeadInteraction(error)) {
      logger.warn({ owner: tag }, 'Component expired before it could be acknowledged');
    } else {
      logger.error({ err: error, owner: tag }, 'Component acknowledgement failed');
    }
    return true;
  }

  const router = deps ?? gatewayRouterDeps(client);
  try {
    const ids = await router.readBotIds(redis);
    if (!ids.includes(tag)) {
      logger.warn({ owner: tag }, 'Nothing in the fleet owns that component');
      return true;
    }

    await router.handOver(
      redis,
      tag,
      encodeInteractionEnvelope({
        payload: raw,
        // A component is answered with a deferred *update*; the mode is
        // carried only so the envelope has one shape.
        deferral: 'ephemeral',
        voiceChannelId: null,
        routedAt: router.now(),
      }),
    );
    logger.info(
      { botId: tag, guildId: interaction.guildId, customId: interaction.customId, via: 'gateway' },
      'Component routed',
    );
  } catch (error) {
    logger.error({ err: error, owner: tag }, 'Component routing failed');
  }
  return true;
}
