/**
 * `BotClient` — the discord.js `Client` extended with this project's services.
 *
 * Everything long-lived (registries, database, Redis, the music engine) hangs
 * off the client so handlers receive it explicitly through their context
 * instead of importing module-level singletons, which keeps them testable.
 */
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getPrismaClient, pingDatabase, type PrismaClient } from '@discord-music/database';
import {
  ConfigurationError,
  DEFERRAL_MANIFEST_KEY,
  DEFERRAL_MANIFEST_TTL_SECONDS,
  fleetScaleDesiredKey,
  fleetScaleStateKey,
  parseScaleState,
  PLAYER_EVENT_CHANNEL,
  PLAYER_STATE_TTL_SECONDS,
  playerRoomIndexKey,
  playerStateKey,
} from '@discord-music/shared';
import {
  closeRedis,
  connectRedis,
  createRedisClient,
  type Redis,
} from '@discord-music/shared/redis';
import { randomUUID } from 'node:crypto';

import {
  Client,
  DiscordAPIError,
  Events,
  GatewayIntentBits,
  Options,
  Partials,
  RESTJSONErrorCodes,
} from 'discord.js';

import { getEnv, getLavalinkNode, isDevelopment, isProduction } from '../config/env.js';
import { getLogger, logger, type Logger } from '../lib/logger.js';
import { PlayerCommandSubscriber } from '../music/command-subscriber.js';
import { InteractionSubscriber } from './interaction-subscriber.js';
import { CipherWarmup } from '../music/cipher-warmup.js';
import { MusicManager } from '../music/music-manager.js';
import type { PlayerRouter } from '../music/player-router.js';
import type { PeerDirectory } from '../music/peers.js';
import { QueueStore } from '../music/queue-store.js';
import { RedisResumeStore, ResumeTracker } from '../music/room-resume.js';
import { DislikesService } from '../services/dislikes-service.js';
import { FavoritesService } from '../services/favorites-service.js';
import { GuildService } from '../services/guild-service.js';
import { PlaylistsService } from '../services/playlists-service.js';
import { SpotifyService } from '../services/spotify-service.js';
import { CommandRegistry } from './command-registry.js';
import { type AiStack, createAiStack } from '../ai/index.js';
import { CooldownManager } from './cooldown.js';
import { EventRegistry } from './event-registry.js';
import { FLEET_SCALER_TICK_MS, FleetScaler } from './fleet-scaler.js';
import { IDLE_TRIM_AFTER_MS, IdleTrimmer } from './idle-trim.js';
import { RawInteractionCache } from './raw-interactions.js';

const moduleDirectory = dirname(fileURLToPath(import.meta.url));

/** discord.js signals a rejected credential with the `TokenInvalid` error code. */
function isInvalidTokenError(error: unknown): boolean {
  return (
    error instanceof Error &&
    ((error as { code?: unknown }).code === 'TokenInvalid' ||
      (error as { code?: unknown }).code === 'TokenMissing')
  );
}

/**
 * Gateway intents.
 *
 * `GuildVoiceStates` is required to know which voice channel a user is in.
 * `GuildMessages` is deliberately omitted: nothing handles message events, and
 * it would stream every message of every server through this process. The
 * player GUI asks Discord for a channel's newest message when it needs to
 * know. `MessageContent` is likewise omitted — all interaction is via slash
 * commands. The primary and the players need the same minimum.
 */
const INTENTS = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] as const;

/**
 * Which Discord application this client logs in as.
 *
 * Discord allows one voice connection per guild per *token*, so playing in
 * several channels of one server at once means running as several
 * applications. The primary is the one users interact with: it owns the slash
 * commands and the dashboard command channel. A player is headless
 * the primary hands a channel to.
 */
export interface BotIdentity {
  readonly token: string;
  /** Application id — slash-command deployment and invite links. */
  readonly clientId: string;
  /** Short name for logs, e.g. "main" or "player-2". */
  readonly label: string;
  readonly role: 'primary' | 'player';
}

export class BotClient extends Client {
  /** Which application this client is. */
  readonly identity: BotIdentity;
  /**
   * Per-client run id.
   *
   * Was process-wide, which was fine when a process was one bot. With a fleet
   * it has to be per client, or the "is a second bot running on this token?"
   * diagnostic reports every player under one id and answers nothing.
   */
  readonly instanceId: string = randomUUID().slice(0, 8);
  readonly commands = new CommandRegistry();
  readonly events = new EventRegistry();
  /**
   * The raw payloads of recent interactions, for the gateway router to hand
   * to another bot. Filled only on the primary; empty everywhere else.
   */
  readonly rawInteractions = new RawInteractionCache();
  readonly logger: Logger = logger;
  readonly prisma: PrismaClient;
  /** Per-user command cooldowns (Redis-backed when available). */
  readonly cooldowns: CooldownManager;
  /** Domain services. Named container because discord.js already owns `client.guilds`. */
  readonly services: {
    readonly guilds: GuildService;
    readonly queueStore: QueueStore;
    readonly favorites: FavoritesService;
    readonly dislikes: DislikesService;
    readonly playlists: PlaylistsService;
    readonly spotify: SpotifyService;
  };
  /**
   * Music engine, or `undefined` when Lavalink is not configured (allowed in
   * development). Commands go through `requireMusic()` for a friendly error.
   */
  readonly music: MusicManager | undefined;

  /**
   * The fleet, seen as one bot.
   *
   * Assigned after construction by the entry point, because it spans every
   * client and none of them can build it alone. Undefined when Lavalink is not
   * configured, exactly as `music` is.
   */
  router: PlayerRouter | undefined;

  /**
   * How siblings reach this container, and how it finds them. Assigned with
   * the router, since both span the fleet.
   */
  peers: PeerDirectory | undefined;

  /**
   * Intent parsing, taste and recommendations. Always present — with nothing
   * configured its services are simply disabled, so callers never branch.
   */
  readonly ai: AiStack;

  /**
   * Redis, or `undefined` when it is not configured or was unreachable at boot.
   *
   * Optional in development so the bot runs without infrastructure; the env
   * schema makes it mandatory in production, and an unreachable server there is
   * a startup failure. Consumers must handle `undefined` and degrade — features
   * that require it should be skipped, not silently behave differently.
   */
  get redis(): Redis | undefined {
    return this.#redis;
  }

  #redis: Redis | undefined;
  #commandSubscriber: PlayerCommandSubscriber | undefined;
  #interactionSubscriber: InteractionSubscriber | undefined;
  /** Keeps this container's presence entry from expiring. */
  #heartbeat: NodeJS.Timeout | undefined;
  /** Primary bot only: warms Lavalink's YouTube cipher after node restarts. */
  #cipherWarmup: CipherWarmup | undefined;
  /** Primary only, when SCALER_ENABLED: decides which player containers run. */
  #fleetScaler: FleetScaler | undefined;
  #fleetScalerTimer: NodeJS.Timeout | undefined;
  /** Drops lookup caches after a spell with no rooms; ticked by the heartbeat. */
  readonly #idleTrim = new IdleTrimmer({
    idleAfterMs: IDLE_TRIM_AFTER_MS,
    trim: () => (this.music?.releaseIdleMemory() ?? 0) + this.ai.cache.clearMemory(),
    onTrim: (released) => {
      this.logger.info(
        { released, player: this.identity.label },
        'Idle: released in-process lookup caches',
      );
    },
  });
  #shuttingDown = false;

  constructor(identity?: BotIdentity) {
    const resolved: BotIdentity = identity ?? {
      token: getEnv().BOT_TOKEN,
      clientId: getEnv().BOT_CLIENT_ID,
      label: 'main',
      role: 'primary',
    };

    super({
      intents: [...INTENTS],
      partials: [Partials.Channel, Partials.GuildMember],
      // Cache only what the bot reads. Message/reaction caches would grow
      // unbounded; emojis, stickers, scheduled events and stage instances
      // arrive with every guild and are never read, in every bot process.
      // Threads stay cached: a music channel may be one.
      makeCache: Options.cacheWithLimits({
        ...Options.DefaultMakeCacheSettings,
        MessageManager: 0,
        ReactionManager: 0,
        BaseGuildEmojiManager: 0,
        GuildEmojiManager: 0,
        GuildStickerManager: 0,
        GuildScheduledEventManager: 0,
        StageInstanceManager: 0,
        GuildMemberManager: {
          maxSize: 200,
          // `guild.members.me` reads this cache; never evict the bot itself.
          keepOverLimit: (member) => member.id === member.client.user.id,
        },
      }),
      // Users are cached forever by default. Members keep their own reference
      // to their user, and nothing reads `client.users`, so drop everyone but
      // the bot itself once an hour.
      sweepers: {
        ...Options.DefaultSweeperSettings,
        users: {
          interval: 3_600,
          filter: () => (user) => user.id !== user.client.user.id,
        },
      },
      allowedMentions: { parse: ['users'], repliedUser: false },
    });

    this.identity = resolved;
    const env = getEnv();

    this.prisma = getPrismaClient({
      databaseUrl: env.DATABASE_URL,
      logQueries: isDevelopment() && env.LOG_LEVEL === 'trace',
    });

    this.#redis =
      env.REDIS_URL === undefined
        ? undefined
        : createRedisClient({ url: env.REDIS_URL, logger: getLogger('redis') });

    this.cooldowns = new CooldownManager(this.#redis);
    this.services = {
      guilds: new GuildService(this.prisma),
      queueStore: new QueueStore(this.prisma),
      favorites: new FavoritesService(this.prisma),
      dislikes: new DislikesService(this.prisma),
      playlists: new PlaylistsService(this.prisma),
      spotify: new SpotifyService(this.prisma),
    };

    const lavalinkNode = getLavalinkNode();
    // A getter, because this client drops its Redis handle if the boot check fails.
    const resumeStore = new RedisResumeStore({ redis: () => this.#redis, botId: resolved.label });
    this.music =
      lavalinkNode === undefined
        ? undefined
        : new MusicManager({
            client: this,
            node: lavalinkNode,
            store: this.services.queueStore,
            guilds: this.services.guilds,
            spotify: this.services.spotify,
            resume: { store: resumeStore, tracker: new ResumeTracker(resumeStore) },
            sharedCacheRedis: () => this.#redis,
            // Realtime events ride the shared Redis connection; without Redis
            // the dashboard simply has no live stream (allowed in development).
            publishEvent: (payload) => {
              this.#redis?.publish(PLAYER_EVENT_CHANNEL, payload).catch(() => 0);
            },
            /**
             * The same payload, retained so a dashboard that connects between
             * events still opens on the real state instead of an empty player.
             * Every event is a full snapshot, so this is a plain last-write-
             * wins SET with no ordering concerns: one bot owns one room, so
             * one writer owns one key, and a stale value is corrected by the
             * very next event.
             *
             * The room index beside it is how the dashboard enumerates a
             * server's rooms without scanning Redis for keys.
             */
            retainEvent: (guildId, voiceChannelId, payload) => {
              const redis = this.#redis;
              if (redis === undefined) return;
              const key = playerStateKey(guildId, voiceChannelId);
              const index = playerRoomIndexKey(guildId);
              if (payload === null) {
                redis.del(key).catch(() => 0);
                redis.srem(index, voiceChannelId).catch(() => 0);
                // Let the room go before anything else can be told to send
                // commands into a container that is no longer in it.
                void this.peers?.release(guildId, voiceChannelId).catch(() => undefined);
                /**
                 * And say so about ourselves, exactly as taking a room does.
                 *
                 * The presence entry is what allocation reads, and it carries
                 * the rooms this container held when it was last written —
                 * including `hasListeners: true`, because that snapshot was
                 * taken while people were in the channel. Leaving it until the
                 * next heartbeat means that for up to `BOT_HEARTBEAT_MS` a bot
                 * that just disconnected still looks like it is playing to a
                 * full room: not idle, and not reclaimable either. The next
                 * `/play` is told every player is busy.
                 *
                 * The player is already out of `#players` by the time this
                 * runs, so `music.rooms` is accurate here.
                 */
                this.#announceSelf();
                return;
              }
              redis.set(key, payload, 'EX', PLAYER_STATE_TTL_SECONDS).catch(() => 0);
              redis.sadd(index, voiceChannelId).catch(() => 0);
              // Claim the room, so a sibling holding a command for it knows
              // where to send it. Written on every event rather than only on
              // connect, which doubles as the heartbeat that keeps the claim
              // from expiring under a long-running session.
              this.#announceRoom(guildId, voiceChannelId);
              // The index must not outlive the snapshots it points at; a room
              // whose bot died without a disconnect would otherwise haunt the
              // dashboard forever.
              redis.expire(index, PLAYER_STATE_TTL_SECONDS).catch(() => 0);
            },
          });

    // The recommendation stack is built unconditionally: with no keys set it is
    // a null LLM and a disabled discovery service, and autoplay falls straight
    // through to its original YouTube-mix behaviour. Building it either way
    // keeps `client.ai` non-optional for every consumer.
    this.ai = createAiStack({
      env,
      prisma: this.prisma,
      dislikes: this.services.dislikes,
      // The same reader `/spotify` and `/play` use. Autoplay reads the linked
      // libraries of whoever is in the voice channel, so the room's own music
      // counts as familiar rather than being invisible to the recommender.
      spotify: this.services.spotify,
      ...(this.#redis && { redis: this.#redis }),
    });
    if (
      this.identity.role === 'primary' &&
      this.music !== undefined &&
      lavalinkNode !== undefined &&
      env.LAVALINK_WARMUP_ENABLED
    ) {
      // Subscribed before login so the node's first 'ready' is not missed.
      this.#cipherWarmup = new CipherWarmup({
        shoukaku: this.music.shoukaku,
        nodeName: lavalinkNode.name,
        identifier: env.LAVALINK_WARMUP_TRACK,
        soundcloudEnabled: env.SOUNDCLOUD_ENABLED,
        intervalMs: env.LAVALINK_WARMUP_INTERVAL_MINUTES * 60_000,
        logger: getLogger('cipher-warmup'),
      });
      this.#cipherWarmup.start();
    }

    /**
     * Every player wires its own autoplay.
     *
     * The resolvers are single-slot setters, which would be a problem if the
     * planner were shared — the last manager to attach would own every room's
     * resolution, and `presentListeners` would report one arbitrary bot's
     * audience for all of them. It is not shared: each client builds its own
     * stack above, so each manager attaches to its own planner and resolves
     * only for its own rooms. The ledger underneath is keyed by room, so two
     * channels of one server keep separate histories, reservations and
     * anti-repeat even though they run on different bots.
     */
    this.music?.attachAutoplay(this.ai.autoplay, this.ai.orchestrator, this.ai.planner);
  }

  /**
   * Load commands and events, verify dependencies, then connect to the gateway.
   *
   * Ordering matters: handlers must be attached before `login()` so no early
   * gateway event is dropped.
   */
  async start(): Promise<void> {
    const startedAt = Date.now();

    const commandsDirectory = isDevelopment()
      ? join(moduleDirectory, '..', 'commands')
      : join(moduleDirectory, 'commands');

    const eventsDirectory = isDevelopment()
      ? join(moduleDirectory, '..', 'events')
      : join(moduleDirectory, 'events');

    /**
     * Every role loads the commands. Only one *registers* them.
     *
     * These used to be the same decision, and it was right while a player
     * could never be handed a command: Discord delivers an interaction to the
     * application that registered it, so a player's registry was unreachable.
     * The router changed that. A command now arrives on a player's queue
     * because the router decided that player owns the caller's channel, and
     * the player has to be able to find and run it.
     *
     * Registration stays the primary's alone — that is `commands:deploy`,
     * which refuses to run as a player, and it is what keeps one `/play` in
     * the picker rather than one per bot.
     */
    await this.commands.loadFrom(commandsDirectory);
    await this.events.loadFrom(eventsDirectory);
    /**
     * The primary keeps what Discord sent, because it may have to forward it.
     *
     * `raw` fires synchronously for every packet before discord.js builds the
     * interaction, so the payload is cached by the time `interactionCreate`
     * runs. Attached before the other handlers and before login so no early
     * packet is missed. Players never route, so they never pay for it.
     */
    if (this.identity.role === 'primary') {
      this.on(Events.Raw, (packet: unknown) => {
        this.rawInteractions.capture(packet);
      });
    }
    this.events.attach(this);

    await this.#verifyDependencies();
    await this.#connect();
    /**
     * Every container listens for dashboard commands, and acts only on the
     * rooms it owns.
     *
     * This used to be the primary's job alone, back when it could reach every
     * player through an in-memory registry. It cannot now, and routing each
     * command through it would add a hop to reach a container that is already
     * subscribed to the same channel. The filter that makes this safe is the
     * one the subscriber has always had: a command names its room, and a
     * container with no player for that room ignores it — so exactly one of
     * them acts.
     */
    await this.#startCommandSubscriber();
    /**
     * Commands that arrive over Redis rather than the gateway.
     *
     * Every bot listens on its own queue — the router has already decided this
     * one owns the caller's channel, so there is nothing here to filter.
     */
    await this.#startInteractionSubscriber();
    this.#startPresenceHeartbeat();
    if (this.identity.role === 'primary') void this.#publishDeferralManifest();
    this.#startFleetScaler();

    this.logger.info(
      { durationMs: Date.now() - startedAt, player: this.identity.label },
      'Bot startup complete',
    );
  }

  /** Advertise that this container serves a room. */
  #announceRoom(guildId: string, voiceChannelId: string): void {
    const peers = this.peers;
    if (peers === undefined) return;
    void peers
      .announce(guildId, voiceChannelId, { botId: this.identity.label })
      .catch(() => undefined);
    /**
     * The promise has been kept, so let it go.
     *
     * A claim exists to cover the gap between being chosen and being connected.
     * This is the far side of that gap: the room is announced, so anybody
     * deciding now can see the real thing. Waiting for the TTL instead would
     * leave this bot looking busy to the next person for fifteen seconds.
     */
    void peers.releaseClaim(this.identity.label, guildId, voiceChannelId).catch(() => undefined);
    // The room set just changed, so the presence entry allocation reads is now
    // out of date. Republishing here is what keeps the gap between a room being
    // taken and the allocator knowing about it down to one Redis write.
    this.#announceSelf();
  }

  /**
   * Publish what this container is and what it is holding.
   *
   * The allocator cannot see a running player any other way: a bot sitting idle
   * owns no rooms, so no amount of room state proves it exists. Written on a
   * short interval *and* whenever the rooms change, so the picture is both
   * current and self-repairing.
   */
  #announceSelf(): void {
    const peers = this.peers;
    if (peers === undefined) return;

    void peers
      .announceSelf({
        botId: this.identity.label,
        clientId: this.identity.clientId,
        role: this.identity.role,
        rooms: this.music?.rooms ?? [],
      })
      .catch(() => undefined);
  }

  /**
   * Re-decide which player containers should run, now rather than at the next
   * tick. Called when a room is promised, so the next spare starts booting the
   * moment the current one is taken. Does nothing unless scaling is on.
   */
  async nudgeScaling(): Promise<void> {
    await this.#fleetScaler?.tick();
  }

  /**
   * Start deciding which player containers should run (see `fleet-scaler.ts`).
   *
   * Primary only, because it is the one process that allocates rooms and so
   * sees the whole fleet. Needs Redis, which is where the decision goes; the
   * scaler container acts on it. Off unless SCALER_ENABLED is set.
   */
  #startFleetScaler(): void {
    const env = getEnv();
    const redis = this.#redis;
    const peers = this.peers;
    if (this.identity.role !== 'primary' || !env.SCALER_ENABLED) return;
    if (redis === undefined || peers === undefined) {
      this.logger.warn('SCALER_ENABLED is set, but Redis is unavailable; player scaling is off');
      return;
    }

    const guilds = this.services.guilds;
    this.#fleetScaler = new FleetScaler({
      managed: new Set(env.SCALER_MANAGED_BOTS),
      idleStopAfterMs: env.SCALER_IDLE_STOP_MS,
      listBots: () => guilds.listBots(),
      liveBots: () => peers.liveBots(),
      claimedRooms: () => peers.claimedRooms(),
      guildIds: () => [...this.guilds.cache.keys()],
      botsInGuild: (guildId) => guilds.botsInGuild(guildId),
      isMember: (guildId, clientId) => this.#isMember(guildId, clientId),
      recordInvited: (guildId, clientId) => guilds.setBotPresence(guildId, clientId, true),
      readState: async () => parseScaleState(await redis.get(fleetScaleStateKey())),
      writeDesired: async (desired, ttlSeconds) => {
        await redis.set(fleetScaleDesiredKey(), JSON.stringify(desired), 'EX', ttlSeconds);
      },
      logger: getLogger('fleet-scaler'),
      now: Date.now,
    });
    this.logger.info({ managed: env.SCALER_MANAGED_BOTS }, 'Player scaling is on');
    void this.#fleetScaler.tick();
    this.#fleetScalerTimer = setInterval(() => {
      void this.#fleetScaler?.tick();
    }, FLEET_SCALER_TICK_MS);
    this.#fleetScalerTimer.unref();
  }

  /**
   * Ask Discord whether a bot is in a server this bot is in.
   *
   * A single-member fetch needs no privileged intent. "Unknown member" is a
   * no; any other failure is "cannot say", so a passing outage is not taken
   * for an answer.
   */
  async #isMember(guildId: string, userId: string): Promise<boolean | undefined> {
    const guild = this.guilds.cache.get(guildId);
    if (guild === undefined) return undefined;
    try {
      await guild.members.fetch({ user: userId, cache: false, force: true });
      return true;
    } catch (error) {
      if (error instanceof DiscordAPIError && error.code === RESTJSONErrorCodes.UnknownMember) {
        return false;
      }
      return undefined;
    }
  }

  /**
   * Keep the presence entry alive.
   *
   * The entry expires on its own, so a container that is killed leaves the
   * fleet without anybody's cooperation — the only kind of cleanup that
   * survives a crash. `unref` so the timer never holds up a shutdown.
   *
   * The same tick checks whether the bot has been idle long enough to release
   * its caches, so idleness costs no timer of its own.
   */
  #startPresenceHeartbeat(): void {
    this.#announceSelf();
    this.#heartbeat = setInterval(() => {
      this.#announceSelf();
      this.#idleTrim.tick(this.music?.rooms.length ?? 0);
    }, getEnv().BOT_HEARTBEAT_MS);
    this.#heartbeat.unref();
  }

  /**
   * Log in to the Discord gateway.
   *
   * discord.js reports a bad credential as `TokenInvalid`, whose message
   * ("An invalid token was provided") does not say *which* value is wrong or
   * where to get a correct one. It is translated into a `ConfigurationError` so
   * it prints as a single actionable line instead of a stack trace — this is an
   * operator problem, not a crash.
   */
  async #connect(): Promise<void> {
    try {
      await this.login(this.identity.token);
    } catch (error) {
      if (isInvalidTokenError(error)) {
        throw new ConfigurationError(
          `The token for player "${this.identity.label}" is not a valid Discord bot token. ` +
            'Copy it from ' +
            'https://discord.com/developers/applications → your application → Bot → Reset Token, ' +
            'then set BOT_TOKEN in .env and re-run `pnpm run check:env`.',
          { cause: error },
        );
      }
      throw error;
    }
  }

  /**
   * Listen for dashboard player commands over Redis pub/sub.
   *
   * Requires both Redis and the music engine; missing either just means live
   * control from the dashboard is off, which #verifyDependencies already
   * reported. Failure here is logged, not fatal — slash commands still work.
   */
  async #startCommandSubscriber(): Promise<void> {
    const redisUrl = getEnv().REDIS_URL;
    if (this.#redis === undefined || redisUrl === undefined || this.router === undefined) return;

    try {
      this.#commandSubscriber = new PlayerCommandSubscriber(redisUrl, this.router);
      await this.#commandSubscriber.start();
    } catch (error) {
      this.logger.warn({ err: error }, 'Dashboard command subscriber failed to start');
      this.#commandSubscriber = undefined;
    }
  }

  /**
   * Whether this container is reading its own routed-command queue.
   *
   * False when Redis is absent or the subscriber failed to start. The
   * gateway router checks it before handing anything to this bot's queue.
   */
  get interactionSubscriberRunning(): boolean {
    return this.#interactionSubscriber?.running ?? false;
  }

  /**
   * Take routed commands off this container's queue.
   *
   * Needs Redis and nothing else — a bot with no audio server can still answer
   * `/help`. Failure is logged rather than fatal: the gateway path still works
   * while the router is being brought up.
   */
  async #startInteractionSubscriber(): Promise<void> {
    const redisUrl = getEnv().REDIS_URL;
    if (this.#redis === undefined || redisUrl === undefined) return;

    try {
      this.#interactionSubscriber = new InteractionSubscriber(redisUrl, this.#redis, this);
      await this.#interactionSubscriber.start();
    } catch (error) {
      this.logger.warn({ err: error }, 'Routed command subscriber failed to start');
      this.#interactionSubscriber = undefined;
    }
  }

  /**
   * Tell the router how each command wants to be acknowledged.
   *
   * Published by the primary alone, because it is the only container that
   * loads the command modules. Best-effort: a missing manifest costs the
   * default, which is the safe one.
   */
  async #publishDeferralManifest(): Promise<void> {
    const redis = this.#redis;
    if (redis === undefined) return;

    try {
      const manifest = this.commands.toDeferralManifest();
      await redis.set(
        DEFERRAL_MANIFEST_KEY,
        JSON.stringify(manifest),
        'EX',
        DEFERRAL_MANIFEST_TTL_SECONDS,
      );
      this.logger.info({ commands: Object.keys(manifest).length }, 'Deferral manifest published');
    } catch (error) {
      this.logger.warn({ err: error }, 'Could not publish the deferral manifest');
    }
  }

  /**
   * Verify dependencies before connecting to the gateway.
   *
   * In production every dependency is mandatory and any failure here is fatal,
   * so a bad deploy is caught at boot rather than mid-command.
   *
   * In development none of them block startup: the bot connects to Discord and
   * commands that need no infrastructure work immediately. Each unavailable
   * dependency is reported once, loudly, at startup.
   */
  async #verifyDependencies(): Promise<void> {
    // All three are checked so a single startup reports the complete picture,
    // rather than surfacing one missing service at a time.
    await this.#verifyRedis();
    this.#reportLavalink();
    await this.#verifyDatabase();
  }

  /**
   * Check PostgreSQL connectivity.
   *
   * `DATABASE_URL` stays mandatory in every environment and `this.prisma` is
   * always a real client — only *reachability* is tolerated in development.
   * Keeping the client non-optional means no feature has to null-check the
   * database; a command that queries while Postgres is down simply fails at
   * that point, which is a far better trade than making every future call site
   * handle an absent client.
   */
  async #verifyDatabase(): Promise<void> {
    if (await pingDatabase(this.prisma)) {
      this.logger.info('Database reachable');
      return;
    }

    const problem = 'Database is unreachable. Check DATABASE_URL and that PostgreSQL is running.';

    if (isProduction()) {
      throw new Error(problem);
    }

    this.logger.warn(
      `${problem} Continuing anyway — any command that reads or writes data will fail until it is running. Start it with \`pnpm run docker:up\`.`,
    );
  }

  async #verifyRedis(): Promise<void> {
    const production = isProduction();

    if (this.#redis === undefined) {
      // Unreachable in production: the env schema requires REDIS_URL there.
      this.logger.warn(
        'REDIS_URL is not set — caching and rate limiting are disabled. Set it before deploying.',
      );
      return;
    }

    try {
      await connectRedis(this.#redis);
      this.logger.info('Redis reachable');
    } catch (error) {
      if (production) throw error;

      // Development: drop the connection and carry on degraded. The underlying
      // socket error was already logged by the client's own error listener, so
      // only the consequence is reported here.
      this.logger.warn(
        'Redis is unreachable — continuing without it. Caching and rate limiting are disabled. Start it with `pnpm run docker:up`.',
      );
      await closeRedis(this.#redis).catch(() => {
        /* Already failing; nothing useful to do. */
      });
      this.#redis = undefined;
    }
  }

  /**
   * Log whether music playback will be available.
   *
   * Lavalink is only connected in Phase 4; this makes its absence visible at
   * startup rather than as a confusing failure on the first `/play`.
   */
  #reportLavalink(): void {
    const node = getLavalinkNode();

    if (node === undefined) {
      this.logger.warn(
        'Lavalink is not configured (LAVALINK_HOST / LAVALINK_PASSWORD) — music playback is disabled.',
      );
      return;
    }

    this.logger.info({ node: node.url, secure: node.secure }, 'Lavalink configured');
  }

  /**
   * Close every connection and exit cleanly. Idempotent — repeated signals
   * (e.g. double Ctrl-C) are ignored while a shutdown is already in progress.
   */
  async shutdown(reason: string): Promise<void> {
    if (this.#shuttingDown) return;
    this.#shuttingDown = true;

    this.logger.info({ reason }, 'Shutting down');

    if (this.#heartbeat !== undefined) clearInterval(this.#heartbeat);
    if (this.#fleetScalerTimer !== undefined) clearInterval(this.#fleetScalerTimer);
    try {
      this.#cipherWarmup?.stop();
    } catch {
      // Best effort: a warm-up timer must never block shutdown.
    }
    // Before anything is torn down, while Redis is still open: destroyAll
    // reports every room as stopped and releases the owner key, so the resume
    // record has to be written first, with "was playing" and the position
    // intact.
    await this.music?.prepareForShutdown().catch((error: unknown) => {
      this.logger.warn({ err: error }, 'Could not save resume records during shutdown');
    });
    // Leave the fleet deliberately rather than by timing out, so a restart is
    // not offered rooms for the minute its old entry would otherwise linger.
    await this.peers?.withdrawSelf(this.identity.label).catch(() => undefined);

    // Players first: they persist their queues and leave voice cleanly while
    // the gateway connection still exists.
    if (this.music !== undefined) {
      await this.music.destroyAll().catch((error: unknown) => {
        this.logger.warn({ err: error }, 'Music teardown failed during shutdown');
      });
    }

    // Prisma is deliberately absent: `getPrismaClient` is a process-wide
    // singleton, so a client disconnecting it would pull the database out from
    // under every other player in the fleet. The entry point owns it and
    // disconnects once, after everyone has stopped.
    const results = await Promise.allSettled([
      this.destroy(),
      this.#redis === undefined ? Promise.resolve() : closeRedis(this.#redis),
      this.#commandSubscriber === undefined ? Promise.resolve() : this.#commandSubscriber.stop(),
      this.#interactionSubscriber === undefined
        ? Promise.resolve()
        : this.#interactionSubscriber.stop(),
    ]);

    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.error({ err: result.reason }, 'Error during shutdown');
      }
    }

    this.logger.info({ player: this.identity.label }, 'Shutdown complete');
  }
}
