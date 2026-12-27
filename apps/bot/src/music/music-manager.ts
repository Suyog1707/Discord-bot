/**
 * Music engine entry point: one Shoukaku instance, one `GuildPlayer` per
 * active guild, and track resolution against Lavalink.
 *
 * Constructed only when Lavalink is configured (`getLavalinkNode()`), so the
 * rest of the bot treats `client.music` as `MusicManager | undefined` and
 * degrades cleanly when the audio server is absent in development.
 */
import {
  encodePlayerEvent,
  isUnreachableError,
  NotFoundError,
  summarizeSocketError,
  UpstreamError,
  ValidationError,
  type MusicSource,
  type PlayerEventType,
  type PlayerSnapshot,
  type RoomState,
} from '@discord-music/shared';
import type { Client } from 'discord.js';
import { z } from 'zod';
import {
  Connectors,
  Constants,
  LoadType,
  Player,
  Shoukaku,
  type LavalinkResponse,
  type Node,
  type Player as LavalinkPlayer,
  type Track as LavalinkTrack,
} from 'shoukaku';

import { delay } from '../lib/delay.js';
import { selectAutoplaySeeds, type AnchorHistoryEntry } from '../ai/anchors.js';
import type { AutoplayPlanner } from '../ai/autoplay-planner.js';
import type { AutoplayEngine } from '../ai/autoplay.js';
import { warmAutoplayBuffer } from '../ai/autoplay-warmup.js';
import type { FamiliarCandidate } from '../ai/familiar-scoring.js';
import { identityOf } from '../ai/identity.js';
import type { MusicOrchestrator } from '../ai/orchestrator.js';
import type { TrackSeed } from '../ai/recommender.js';
import type { AutoplaySessionStore, SessionEntry } from '../ai/session.js';
import type { LavalinkNode } from '../config/env.js';
import { getEnv } from '../config/env.js';
import { getLogger } from '../lib/logger.js';
import type { Redis } from '@discord-music/shared/redis';
import {
  parseLavalinkTrack,
  parseLavalinkTracks,
  SharedCacheTier,
  sharedCacheKey,
  type SharedAdapter,
} from './shared-cache.js';
import type { GuildService } from '../services/guild-service.js';
import type { SpotifyService } from '../services/spotify-service.js';
import { decideHandover } from './channel-handover.js';
import { decideVoiceCleanup } from './voice-cleanup.js';
import { SessionDjRegistry } from './session-dj.js';
import { roomIdOf, roomRefOf, type RoomRef } from '../ai/room.js';
import {
  claimReconnect,
  decideVoiceClose,
  expiredReconnects,
  releaseReconnect,
  type ReconnectBudget,
  type ReconnectClaim,
} from './voice-close.js';
import { assessAudioHealth, type LavalinkStatsLike } from './audio-health.js';
import { ControllerMessage } from './controller.js';
import { GuildPlayer } from './guild-player.js';
import { LEFT_OUT, type LeftOutSong } from './left-out.js';
import {
  clearLocalSpotifySearchCache,
  isSpotifyUrl,
  isSpotifyWebUrl,
  resolveSpotifyUrl,
  normaliseSpotifySearchQuery,
  searchSpotifyBestSettled,
  setSharedSpotifySearchCache,
} from './spotify-resolver.js';
import {
  canonicalKey,
  canonicalTrack,
  describeCanonical,
  joinedArtists,
  type CanonicalTrack,
} from './canonical-track.js';
import {
  requestedVariantsOf,
  type MatchCandidate,
  type PlaybackProvider,
} from './candidate-matcher.js';
import { AUTOPLAY_WEIGHTS } from './match-config.js';
import {
  clearLocalMetadataCache,
  identifyCanonicalTrackSettled,
  setSharedMetadataCache,
} from './metadata-providers.js';
import { QueryAliasCache, type QueryAlias } from './query-alias.js';
import {
  resolvePlayback,
  ResolutionCache,
  type ResolvedPlayback,
  type ResolveOptions,
} from './playback-resolver.js';
import { getResolutionSettings, providerOrderFor } from './resolution-settings.js';
import {
  explainSoundcloudLinkFailure,
  isSoundcloudSearchIdentifier,
  soundcloudSearchRefusal,
} from './soundcloud.js';
import type { SpotifyResolution, SpotifyTrackMeta } from './spotify-resolver.js';
import type { PersistedQueue, QueueStore, StayConnectedSession } from './queue-store.js';
import {
  decideStayConnectedRestore,
  restorePlayingRooms,
  RESUME_CHECKPOINT_INTERVAL_MS,
  RESUME_NODE_READY_TIMEOUT_MS,
  type PlayingRoomView,
  type ResumeStore,
  type ResumeTracker,
} from './room-resume.js';
import {
  clearLocalPlatformLinksCache,
  resolvePlatformLinks,
  type PlatformLinks,
} from './platform-links.js';
import {
  buildSearchQuery,
  fromLavalinkTrack,
  pendingTrack,
  playbackSourceOf,
  trackOrigin,
  type QueuedTrack,
} from './track.js';

const logger = getLogger('music');
const audioHealthLogger = getLogger('audio-health');

/** How often to re-probe an audio server that Shoukaku gave up on. */
const RECONNECT_PROBE_INTERVAL_MS = 30_000;
/**
 * Attempts at the Discord voice handshake before a join is reported as failed.
 *
 * Two, not more: the first failure is what clears a stale voice state, so the
 * second attempt is the one that runs under the conditions we actually want.
 * Anything beyond that is waiting on Discord and costs another full timeout.
 */
const VOICE_JOIN_ATTEMPTS = 2;
/** Time for Discord to register a forced disconnect before rejoining. */
const VOICE_RESET_SETTLE_MS = 500;
/** Pause between tearing a dead voice session down and rebuilding it. */
const VOICE_RECONNECT_DELAY_MS = 1_000;
/**
 * After a Lavalink restart, how many rooms are moved onto the new session at
 * once. Each rebuild is a voice leave and join; every room at once would be a
 * burst of voice gateway traffic and a flood of Lavalink player creations.
 */
const SESSION_REBUILD_CONCURRENCY = 3;
/**
 * A room whose session was rebuilt this recently is not rebuilt again for an
 * error: if the fresh session also says "Session not found" another rebuild
 * will not help, and retrying per track would walk the whole queue into it.
 */
const SESSION_REBUILD_COOLDOWN_MS = 60_000;
/** Reconnects allowed per guild inside {@link VOICE_RECONNECT_WINDOW_MS}. */
const VOICE_RECONNECT_MAX_ATTEMPTS = 3;
/**
 * Window the attempt budget is counted over.
 *
 * A voice server that closes the socket the moment it opens would otherwise
 * have the bot rejoining forever. Past the budget the player is torn down: a
 * guild with no player is recoverable with `/play`, where one wedged in a
 * reconnect loop is not.
 */
const VOICE_RECONNECT_WINDOW_MS = 60_000;
/**
 * How long a rebuilt session must hold before the next drop is treated as a
 * fresh incident rather than another turn of the same loop.
 *
 * A flaky network that drops the socket every few minutes recovers cleanly
 * every time, and used to spend its whole budget doing so — three good
 * reconnects inside a minute tore down a session that was working. A socket
 * that dies again within seconds of coming back is the pathology the budget
 * is actually for, and it still counts.
 */
const VOICE_RECONNECT_STABILITY_MS = 30_000;
/** How long a Lavalink REST call may take before the bot gives up on it. */
const LAVALINK_REST_TIMEOUT_MS = 15_000;
/** A reachability probe should answer immediately or not at all. */
const PROBE_TIMEOUT_MS = 2_000;
/**
 * How many tracks one autoplay top-up adds. Deliberately tiny — Smart-Shuffle
 * style just-in-time batches: each pair is generated fresh from the taste
 * anchors plus the feedback on the pair before it, so a mediocre pick costs
 * two songs, not a queue. Large batches also drift structurally: fifteen picks
 * from one generation wholesale replace the "recent listening" context the
 * next generation reads.
 */
const AUTOPLAY_PICK_TARGET = 2;
/** Ceiling on one refill request, whatever the caller asks for. */
const AUTOPLAY_MAX_PICKS = 10;

export interface ResolveResult {
  readonly tracks: readonly QueuedTrack[];
  /** Set when the identifier resolved to a whole playlist. */
  readonly playlistName: string | null;
  /** Present when the collection has more tracks than were returned above. */
  readonly background?: SpotifyExpansion;
  /**
   * The source withheld part of the collection and no amount of paging will
   * retrieve it — currently only Spotify's public embed, which caps at 100.
   */
  readonly truncated?: boolean;
  /**
   * Songs of the collection that cannot be played, by name. Complete once
   * `background` has run.
   */
  readonly leftOut?: readonly LeftOutSong[];
}

export interface SpotifyExpansion {
  /**
   * Queue the rest of the collection by name, in order, without searching for
   * any audio: the player does that shortly before each song's turn.
   *
   * @returns How many songs were handed to `onTracks`.
   */
  readonly run: (onTracks: (tracks: readonly QueuedTrack[]) => Promise<void>) => Promise<number>;
}

/**
 * Songs handed over per step when a collection is queued by name. Small enough
 * that a nearly full queue still takes what fits.
 */
const NAME_BATCH_SIZE = 50;

/** Queue entry for a Spotify song whose audio has not been searched for. */
export function pendingFromSpotify(
  song: SpotifyTrackMeta,
  requestedBy: { readonly id: string; readonly name: string },
  preference?: PlaybackProvider,
): QueuedTrack {
  return pendingTrack(
    {
      title: song.title,
      author: song.artist,
      durationMs: song.durationMs,
      uri: song.spotifyUrl,
      artworkUrl: song.artworkUrl,
      source: 'spotify',
      match: {
        isrc: song.isrc,
        album: song.album,
        ...(preference === undefined ? {} : { preference }),
      },
    },
    requestedBy,
  );
}

/**
 * How long a Lavalink search result is reused for the same query.
 *
 * Spotify playback is one search per track, so replaying a playlist otherwise
 * repeats hundreds of identical searches. Encoded tracks stay playable well
 * beyond this window — Lavalink re-resolves the stream when it plays them.
 */
const SEARCH_CACHE_TTL_MS = 30 * 60_000;
const SEARCH_CACHE_MAX_ENTRIES = 2_000;
/** Results kept per search for ranking. Beyond this the tail is never the release. */
const SEARCH_CANDIDATE_LIMIT = 10;

/**
 * How stale a channel's saved queue may be and still come back when the bot
 * returns to it.
 *
 * The point of per-channel queues is that stepping away and coming back
 * resumes the room, not that a list from last week ambushes whoever plays
 * next. Twelve hours comfortably covers "we moved rooms" and "the bot idled
 * out an hour ago"; beyond that the channel starts clean.
 */
const QUEUE_RESUME_WINDOW_MS = 12 * 60 * 60_000;

/**
 * Accept threshold when no catalogue could identify the query.
 *
 * Three of the strongest signals — a canonical runtime, a known artist and an
 * ISRC — are simply absent on this path, so scores land far lower than they do
 * for an identified track and the full threshold would reject everything. The
 * vetoes, the ranking and the version rules are unchanged: this lowers the bar
 * for evidence, not the standard for what counts as a song.
 */
const UNIDENTIFIED_ACCEPT_SCORE = 28;

/**
 * Where a caller wants the audio to come from.
 *
 * `auto` is the architecture's default and means "ask the metadata layer what
 * this song is, then try the playback providers in priority order". The two
 * explicit values pin resolution to one provider, which is what `/play
 * source:` has always done and what the alternative-source recovery needs.
 */
export type PlaybackPreference = 'auto' | PlaybackProvider;

/**
 * A Lavalink result wearing the matcher's interface.
 *
 * The scorer works on plain fields; the Lavalink object rides along so the
 * winner can be handed back as the thing the player actually needs.
 */
interface LavalinkCandidate extends MatchCandidate {
  readonly track: LavalinkTrack;
}

/** A search already in flight for one provider; see `ResolveOptions.seed`. */
type ResolveSeed = NonNullable<ResolveOptions<LavalinkCandidate>['seed']>;

function toCandidate(track: LavalinkTrack): LavalinkCandidate {
  return {
    title: track.info.title,
    author: track.info.author,
    durationMs: track.info.length,
    isStream: track.info.isStream,
    identifier: track.info.identifier,
    // Lavalink v4 surfaces the ISRC when the source manager knows one. It is
    // the strongest signal the matcher has and costs nothing to carry.
    isrc: track.info.isrc ?? null,
    uri: track.info.uri ?? null,
    track,
  };
}

const resolvedSchema = z.object({
  track: z.unknown(),
  provider: z.enum(['youtube', 'soundcloud']),
  score: z.number(),
  reasons: z.array(z.string()),
  authoritative: z.boolean(),
});

/**
 * Shares accepted resolutions through Redis. Only the Lavalink track and the
 * verdict travel; the candidate is rebuilt with {@link toCandidate} so the two
 * can never disagree about what the scorer saw.
 */
export function resolutionAdapter(
  tier: SharedCacheTier,
): SharedAdapter<ResolvedPlayback<LavalinkCandidate>> {
  return {
    read: (key) =>
      tier.read(sharedCacheKey('resolve', key), (raw) => {
        const parsed = resolvedSchema.safeParse(raw);
        if (!parsed.success) return undefined;
        const track = parseLavalinkTrack(parsed.data.track);
        if (track === undefined) return undefined;
        return {
          candidate: toCandidate(track),
          provider: parsed.data.provider,
          score: parsed.data.score,
          reasons: parsed.data.reasons,
          authoritative: parsed.data.authoritative,
        };
      }),
    write: (key, value, ttlMs) => {
      tier.write(
        sharedCacheKey('resolve', key),
        {
          track: value.candidate.track,
          provider: value.provider,
          score: value.score,
          reasons: value.reasons,
          authoritative: value.authoritative,
        },
        ttlMs,
      );
    },
  };
}

/** Canonical identity for a Spotify recording. */
function canonicalFromSpotify(meta: SpotifyTrackMeta): CanonicalTrack {
  return canonicalTrack({
    title: meta.title,
    artist: meta.artist,
    album: meta.album,
    durationMs: meta.durationMs,
    isrc: meta.isrc,
    provider: 'spotify',
    providerId: meta.spotifyId,
    url: meta.spotifyUrl,
    artworkUrl: meta.artworkUrl,
  });
}

/**
 * Re-exported, not defined here.
 *
 * `RoomState` is a wire type — it is what a container publishes about itself,
 * and what the command router reads to decide who takes a channel — so it lives
 * in `@discord-music/shared` beside the allocation that consumes it. It is
 * re-exported here because this is where a room's state is produced, and that
 * is the import every bot-side caller reaches for.
 */
export type { RoomState };

export interface JoinOptions {
  readonly guildId: string;
  readonly voiceChannelId: string;
  readonly textChannelId: string;
  readonly shardId: number;
  /** Primary listener to start with — the restore path passes the persisted one. */
  readonly listenerId?: string | null;
  /**
   * Whether entering a channel brings back the queue it was left with.
   * Default true. The 24/7 startup path sets it false because it loads and
   * restores the queue itself, with its own cursor handling.
   */
  readonly resumeSavedQueue?: boolean;
  /**
   * Called the moment the voice join is about to go out — only when this call
   * actually joins. Everything before it is setup, and the `/play` timeline
   * needs that line drawn to say whether the wait was ours or Discord's.
   */
  readonly onJoinStarted?: () => void;
  /**
   * The command router already chose this bot for this channel and reserved
   * it. The room router then trusts that choice instead of re-reading the
   * whole fleet to reach the same answer.
   */
  readonly routed?: boolean;
}

/** What a fresh join brought back with it, for the command to mention. */
export interface ResumeNotice {
  readonly voiceChannelId: string;
  readonly trackCount: number;
}

export class MusicManager {
  readonly shoukaku: Shoukaku;
  readonly #players = new Map<string, GuildPlayer>();
  readonly #client: Client;
  readonly #store: QueueStore;
  readonly #guilds: GuildService;
  readonly #spotify: SpotifyService;
  readonly #node: LavalinkNode;
  /** Nodes already carrying a give-up listener, so retries never double-log. */
  readonly #watchedNodes = new WeakSet<Node>();
  #reconnectTimer: NodeJS.Timeout | undefined;

  /**
   * Remembers which rooms this bot is playing in, so a restart can rejoin
   * them. Absent in tests and wherever nothing needs resuming.
   */
  readonly #resume: { readonly tracker: ResumeTracker; readonly store: ResumeStore } | undefined;
  #resumeCheckpoint: NodeJS.Timeout | undefined;
  /**
   * Set once shutdown begins. A voice socket closing during the teardown is
   * the teardown, not a fault to rebuild from.
   */
  #shuttingDown = false;
  /**
   * Guilds with a restart restore in flight. A /play landing on the same bot
   * in that window waits for it, then finds the player the restore built
   * instead of racing it into a second join.
   */
  readonly #restoring = new Map<string, Promise<unknown>>();

  /**
   * The recommendation-backed autoplay engine, when the AI stack is configured.
   * Undefined leaves autoplay on its original YouTube-mix behaviour.
   */
  #autoplay: AutoplayEngine | undefined;
  /** Kept so the mix / artist-search fallback can apply the seed language + style constraint. */
  #planner: AutoplayPlanner | undefined;
  /** The engine's session store — played/queued/reserved state per guild. */
  #autoplaySession: AutoplaySessionStore | undefined;

  readonly #publishEvent: ((payload: string) => void) | undefined;
  readonly #retainEvent:
    ((guildId: string, voiceChannelId: string, payload: string | null) => void) | undefined;
  readonly #controllers = new Map<string, ControllerMessage>();
  /** Insertion-ordered so the oldest entry is the one evicted at capacity. */
  /**
   * Whole result lists, not just the winner. Ranking needs the alternatives,
   * and caching only the first result would have meant a second network round
   * trip for the same query the moment anything wanted to compare candidates.
   */
  readonly #searchCache = new Map<
    string,
    { candidates: readonly LavalinkTrack[]; expiresAt: number }
  >();

  /**
   * Accepted resolutions, keyed by canonical identity (ISRC where there is
   * one). Replaying a playlist, or two guilds asking for the same song, skips
   * the whole provider walk. Only confident matches are ever stored — see
   * `ResolutionCache`.
   */
  readonly #resolutionCache: ResolutionCache<LavalinkCandidate>;

  /**
   * Typed query -> canonical key of the resolution that answered it, so a
   * repeat skips every catalogue and playback search. See `query-alias.ts`.
   */
  readonly #queryAliases: QueryAliasCache;

  /** Redis-backed L2 under the search cache; absent means memory-only. */
  readonly #sharedCache: SharedCacheTier | undefined;

  /**
   * Queues brought back by the most recent join, waiting to be reported.
   * Consumed by whichever command caused the join; dropped if nobody asks.
   */
  readonly #resumeNotices = new Map<string, ResumeNotice>();

  /** Guilds currently rebuilding a voice connection, and their recent attempts. */
  readonly #voiceReconnects = new Map<string, ReconnectBudget>();
  /**
   * The Lavalink session each room's player was last bound to, and when. One
   * rebuild per room per session is what keeps two `ready` events, or a ready
   * racing a failing /play, from rebuilding a room twice.
   */
  readonly #roomSessions = new Map<string, { readonly sessionId: string; readonly at: number }>();
  /** Rebuilds in flight, so concurrent triggers share one instead of racing. */
  readonly #sessionRebuilds = new Map<string, Promise<boolean>>();
  /** Rooms whose rebuild may leave voice; see {@link isRebuildingSession}. */
  readonly #rebuildingSessions = new Set<string>();
  /** Serialises the post-restart sweeps: a second ready waits for the first. */
  #sessionSweep: Promise<void> = Promise.resolve();

  /**
   * Session hosts and their DJ grants.
   *
   * Public because the command guard reads it on every control command. It
   * lives here rather than on `GuildPlayer` so a voice reconnect — which
   * destroys and rebuilds the player — cannot strip everyone's DJ mid-session.
   */
  readonly sessionDj = new SessionDjRegistry();

  constructor(options: {
    readonly client: Client;
    readonly node: LavalinkNode;
    readonly store: QueueStore;
    readonly guilds: GuildService;
    readonly spotify: SpotifyService;
    /** Serialised event sink; absent when Redis is not configured. */
    readonly publishEvent?: (payload: string) => void;
    /**
     * Sink for the *retained* copy of the same event: the latest snapshot a
     * dashboard connecting later should be handed. `null` means the player is
     * gone and the retained state must be dropped. Absent when Redis is not
     * configured.
     */
    readonly retainEvent?: (
      guildId: string,
      voiceChannelId: string,
      payload: string | null,
    ) => void;
    /** Resume bookkeeping for restarts; see {@link ResumeTracker}. */
    readonly resume?: { readonly tracker: ResumeTracker; readonly store: ResumeStore };
    /**
     * Redis as a shared L2 under the search, resolution and catalogue caches.
     * A getter because the client may drop its handle after boot. Absent means
     * every cache stays per-process, which is how tests and bare dev run.
     */
    readonly sharedCacheRedis?: () => Redis | undefined;
  }) {
    this.#client = options.client;
    this.#store = options.store;
    this.#guilds = options.guilds;
    this.#spotify = options.spotify;
    this.#node = options.node;
    this.#publishEvent = options.publishEvent;
    this.#retainEvent = options.retainEvent;
    this.#resume = options.resume;

    this.#sharedCache =
      options.sharedCacheRedis === undefined
        ? undefined
        : new SharedCacheTier({ redis: options.sharedCacheRedis });
    this.#resolutionCache = new ResolutionCache<LavalinkCandidate>(
      undefined,
      undefined,
      this.#sharedCache === undefined ? undefined : resolutionAdapter(this.#sharedCache),
    );
    this.#queryAliases = new QueryAliasCache(this.#sharedCache);
    setSharedMetadataCache(this.#sharedCache);
    setSharedSpotifySearchCache(this.#sharedCache);

    this.shoukaku = new Shoukaku(
      new Connectors.DiscordJS(options.client),
      [
        {
          name: options.node.name,
          url: options.node.url,
          auth: options.node.auth,
          secure: options.node.secure,
        },
      ],
      {
        resume: true,
        resumeTimeout: 30,
        reconnectTries: 5,
        reconnectInterval: 5,
        // Shoukaku's default is 60s. A Lavalink that stops answering player
        // updates then holds every /play for two minutes (60s x the join retry)
        // before failing. Track lookups finish in well under this.
        restTimeout: LAVALINK_REST_TIMEOUT_MS,
        // Player state moves elsewhere if a node dies (single node today, but
        // correct once more are added).
        moveOnDisconnect: true,
        userAgent: 'discord-music-platform/0.1.0',
      },
    );

    this.shoukaku.on('ready', (name, lavalinkResume) => {
      this.#ensureGiveUpWatched();
      logger.info({ node: name, resumed: lavalinkResume }, 'Lavalink node ready');
      // A resumed session still has its players. A fresh one (Lavalink was
      // recreated, or its resume window lapsed) has none, while every existing
      // room keeps a Shoukaku player bound to the dead session: each later
      // request fails with "Session not found" until somebody /disconnects.
      if (!lavalinkResume) this.#queueSessionSweep();
    });
    this.shoukaku.on('error', (name, error) => {
      this.#ensureGiveUpWatched();
      // An absent audio server is an operator problem, not a fault: Node reports
      // it as an AggregateError whose stack is a wall of duplicated frames
      // saying nothing the address does not. Log the address and move on — the
      // give-up handler explains what to do about it.
      if (isUnreachableError(error)) {
        logger.warn({ node: name, ...summarizeSocketError(error) }, 'Lavalink node unreachable');
        return;
      }
      logger.error({ err: error, node: name }, 'Lavalink node error');
    });
    // Lavalink pushes a `stats` op about once a minute. Shoukaku re-emits every
    // node message as 'raw' (before it stores the payload on `node.stats`), so
    // the payload is read from the event itself. Observation only: playback is
    // never touched.
    this.shoukaku.on('raw', (name, json) => {
      if (typeof json !== 'object' || json === null || (json as { op?: unknown }).op !== 'stats') {
        return;
      }
      const report = assessAudioHealth(json as LavalinkStatsLike);
      if (report === null) return;
      audioHealthLogger[report.level]({ node: name, ...report.fields }, report.message);
    });
    this.shoukaku.on('close', (name, code, reason) => {
      logger.warn(
        { node: name, code, reason: reason === '' ? undefined : reason },
        'Lavalink node closed',
      );
    });
    this.shoukaku.on('reconnecting', (name, triesLeft) => {
      this.#ensureGiveUpWatched();
      logger.warn({ node: name, triesLeft }, 'Lavalink node reconnecting');
    });

    this.#startNodeSupervisor();

    if (this.#resume !== undefined) {
      const { tracker } = this.#resume;
      // A crash gives no chance to write a final position, so positions are
      // checkpointed while playing. `unref` so it never holds up an exit.
      this.#resumeCheckpoint = setInterval(() => {
        void tracker.checkpoint(this.#roomViews());
      }, RESUME_CHECKPOINT_INTERVAL_MS);
      this.#resumeCheckpoint.unref();
    }
  }

  /** What the resume tracker needs to know about one guild's room. */
  #roomView(guildId: string): PlayingRoomView | undefined {
    const player = this.#players.get(guildId);
    if (player === undefined) return undefined;
    return {
      guildId,
      voiceChannelId: player.voiceChannelId,
      textChannelId: player.textChannelId,
      isPlaying: player.isPlaying,
      paused: player.paused,
      currentIdentifier: player.queue.current?.identifier ?? null,
      currentIndex: player.queue.currentIndex,
      positionMs: Math.max(0, Math.round(player.positionMs)),
    };
  }

  #roomViews(): PlayingRoomView[] {
    return [...this.#players.keys()]
      .map((guildId) => this.#roomView(guildId))
      .filter((view): view is PlayingRoomView => view !== undefined);
  }

  /**
   * Freeze the resume records at their last true state, before the teardown.
   *
   * `destroyAll` reports every room as stopped and releases the owner key;
   * left to run first it would erase "was playing" and the position. This
   * writes them, then makes every later sync a no-op.
   */
  async prepareForShutdown(): Promise<void> {
    this.#shuttingDown = true;
    if (this.#resumeCheckpoint !== undefined) clearInterval(this.#resumeCheckpoint);
    this.#resumeCheckpoint = undefined;
    await this.#resume?.tracker.beginShutdown(this.#roomViews());
  }

  /** Resolve true once a Lavalink node is usable; false if none shows up in time. */
  async #whenNodeReady(timeoutMs: number): Promise<boolean> {
    if (this.isAvailable) return true;
    return new Promise<boolean>((resolve) => {
      const finish = (ready: boolean): void => {
        clearTimeout(timer);
        this.shoukaku.off('ready', onReady);
        resolve(ready);
      };
      const onReady = (): void => {
        finish(true);
      };
      const timer = setTimeout(() => {
        finish(false);
      }, timeoutMs);
      this.shoukaku.on('ready', onReady);
    });
  }

  /**
   * Rejoin what this bot was playing before the restart, and continue it.
   *
   * Runs on every bot (each restores its OWN rooms); `stayConnected` adds the
   * 24/7 pass, which only the primary runs.
   */
  async restoreAfterRestart(options: { readonly stayConnected: boolean }): Promise<void> {
    if (!(await this.#whenNodeReady(RESUME_NODE_READY_TIMEOUT_MS))) {
      logger.warn('Lavalink never became ready; nothing restored after restart');
      return;
    }

    const resume = this.#resume;
    if (resume !== undefined) {
      await restorePlayingRooms({
        store: resume.store,
        now: () => Date.now(),
        guildPresent: (guildId) => this.#client.guilds.cache.has(guildId),
        channelIsVoice: (guildId, voiceChannelId) =>
          this.#client.guilds.cache
            .get(guildId)
            ?.channels.cache.get(voiceChannelId)
            ?.isVoiceBased() === true,
        humanListeners: (_guildId, voiceChannelId) => this.#listenerCountIn(voiceChannelId),
        hasPlayer: (guildId) => this.#players.has(guildId),
        // Not #savedQueueFor: how old the save may be is the record's call.
        loadQueue: async (guildId, voiceChannelId) =>
          this.#store.loadPersisted(guildId, voiceChannelId),
        startRoom: async ({ record, queue, index, positionMs }) => {
          const { guildId } = record;
          const guild = this.#client.guilds.cache.get(guildId);
          if (guild === undefined) throw new Error('guild left the cache');
          const work = (async (): Promise<void> => {
            const listener =
              queue.listenerId ??
              [...queue.tracks]
                .reverse()
                .find((track) => trackOrigin(track) === 'user' && track.requestedById !== '0')
                ?.requestedById ??
              null;
            const player = await this.#getOrCreatePlayer({
              guildId,
              voiceChannelId: record.voiceChannelId,
              textChannelId: record.textChannelId ?? queue.textChannelId,
              shardId: guild.shardId,
              listenerId: listener,
              // The queue is restored right here with the record's cursor.
              resumeSavedQueue: false,
            });
            player.queue.restore(queue.tracks, index, queue.loopMode);
            await player.setVolume(queue.volume);
            if (listener !== null) {
              void this.#autoplaySession
                ?.setListener(roomIdOf(guildId, record.voiceChannelId), listener)
                .catch(() => undefined);
            }
            await player.startAt(index, positionMs);
            this.#syncSessionQueue(guildId);
            if (player.queue.current === null) {
              throw new Error('nothing was playing after the restore');
            }
          })();
          this.#restoring.set(guildId, work);
          try {
            await work;
          } finally {
            this.#restoring.delete(guildId);
          }
        },
        logger,
      });
    }

    if (options.stayConnected) await this.restoreStayConnectedPlayers();
  }

  /**
   * Announce the moment Shoukaku stops retrying.
   *
   * The manager never re-emits `disconnect` despite declaring it — `addNode`
   * subscribes to the node's own event only to drop it from the pool — so this
   * listens to the node directly. Without it the bot simply falls silent after
   * the last retry, which is exactly when an operator needs to be told why
   * music stopped working.
   *
   * Attached on demand rather than in the constructor: the discord.js connector
   * does not register the node until the gateway client is ready, so there is
   * nothing to subscribe to until the first node event arrives.
   */
  #ensureGiveUpWatched(): void {
    const node = this.shoukaku.nodes.get(this.#node.name);
    if (node === undefined || this.#watchedNodes.has(node)) return;
    this.#watchedNodes.add(node);

    node.once('disconnect', (movedPlayers) => {
      logger.warn(
        { node: this.#node.name, address: this.#node.url, movedPlayers },
        'Lavalink gave up reconnecting — music commands are unavailable until it returns. ' +
          'Start it with `pnpm run docker:up`; the bot re-checks every 30s.',
      );
    });
  }

  /**
   * Restore an audio server that Shoukaku has abandoned.
   *
   * Once `reconnectTries` is exhausted the node is deleted from the pool and
   * never retried, so a Lavalink that comes up late — the normal case when the
   * bot starts before the audio container has finished booting — stays dead
   * until the process restarts. Re-adding it is only safe once the server is
   * actually answering: Shoukaku 4.3.0 also discards a retry that *succeeds*
   * after an earlier failure (`connectError` is never cleared on the success
   * path), so the probe guarantees the first attempt is the one that lands.
   */
  #startNodeSupervisor(): void {
    if (this.#reconnectTimer !== undefined) return;

    const timer = setInterval(() => {
      void this.#superviseNode();
    }, RECONNECT_PROBE_INTERVAL_MS);
    // Never hold the process open purely to retry an optional dependency.
    timer.unref();
    this.#reconnectTimer = timer;
  }

  #stopNodeSupervisor(): void {
    if (this.#reconnectTimer === undefined) return;
    clearInterval(this.#reconnectTimer);
    this.#reconnectTimer = undefined;
  }

  async #superviseNode(): Promise<void> {
    const node = this.shoukaku.nodes.get(this.#node.name);
    // Present means connected, still retrying, or closing — Shoukaku owns all
    // three, and stepping in would open a second socket.
    if (node !== undefined && node.state !== Constants.State.DISCONNECTED) return;

    if (!(await this.#isNodeReachable())) return;

    logger.info({ node: this.#node.name }, 'Lavalink reachable again — rejoining the node pool');
    if (node !== undefined) this.shoukaku.removeNode(this.#node.name, 'Replaced by supervisor');
    this.shoukaku.addNode({
      name: this.#node.name,
      url: this.#node.url,
      auth: this.#node.auth,
      secure: this.#node.secure,
    });
    this.#ensureGiveUpWatched();
  }

  /**
   * Drop any voice state left over from a previous attempt or a previous run.
   *
   * Callers reach this only when the guild has no `GuildPlayer`, so anything
   * still holding voice is a leftover, in one of two shapes:
   *
   *   - Shoukaku kept a connection whose player never made it into
   *     `#players`. Its own teardown is the one that also tells Discord.
   *   - Discord has the bot in a channel with nothing behind it — a previous
   *     process that died without a graceful shutdown, or a handshake that
   *     timed out (`joinVoiceChannel` drops its connection on failure but
   *     never sends the matching disconnect).
   *
   * @returns Whether anything was cleared, so the caller can let it settle.
   */
  async #clearLeftoverVoiceState(guildId: string, shardId: number): Promise<boolean> {
    const channelId = this.#client.guilds.cache.get(guildId)?.members.me?.voice.channelId ?? null;
    const cleanup = decideVoiceCleanup({
      shoukakuHoldsGuild:
        this.shoukaku.connections.has(guildId) || this.shoukaku.players.has(guildId),
      discordVoiceChannelId: channelId,
    });

    switch (cleanup) {
      case 'connection':
        logger.info({ guildId }, 'Releasing a Shoukaku connection with no player behind it');
        await this.shoukaku.leaveVoiceChannel(guildId);
        return true;
      case 'voice-state':
        logger.info(
          { guildId, channelId },
          'Clearing a voice state with no connection behind it before joining',
        );
        this.#resetVoiceState(guildId, shardId);
        return true;
      case 'none':
        return false;
    }
  }

  /** Force this bot out of whatever voice channel Discord thinks it occupies. */
  #resetVoiceState(guildId: string, shardId: number): void {
    this.shoukaku.connector.sendPacket(
      shardId,
      {
        op: 4,
        d: { guild_id: guildId, channel_id: null, self_deaf: false, self_mute: false },
      },
      false,
    );
  }

  /**
   * Join a voice channel, surviving a stale voice state.
   *
   * Joining a channel Discord already believes the bot occupies is a no-op to
   * Discord: it sends no `VOICE_SERVER_UPDATE`, so Shoukaku waits out its full
   * timeout and throws "The voice connection is not established in 15
   * seconds". That is what left a 24/7 guild silent after a restart — the
   * restore ran once, hit the leftover state from the previous process, and
   * gave up. Clearing the state first makes the join a real transition, and
   * the retry covers a handshake that fails for Discord's own reasons.
   */
  async #joinVoiceChannel(
    guildId: string,
    voiceChannelId: string,
    shardId: number,
  ): Promise<LavalinkPlayer> {
    let lastError: unknown;

    for (let attempt = 1; attempt <= VOICE_JOIN_ATTEMPTS; attempt += 1) {
      if (await this.#clearLeftoverVoiceState(guildId, shardId)) {
        await delay(VOICE_RESET_SETTLE_MS);
      }

      try {
        return await this.shoukaku.joinVoiceChannel({
          guildId,
          channelId: voiceChannelId,
          shardId,
          deaf: true,
        });
      } catch (error) {
        // The REST call to Lavalink timed out: Discord is not at fault, so
        // clearing the voice state and waiting out a second timeout only
        // doubles the user's wait.
        if (error instanceof DOMException && error.name === 'AbortError') {
          logger.warn(
            { err: error, guildId, channelId: voiceChannelId },
            'Lavalink did not answer the voice join',
          );
          throw new UpstreamError(
            'The music server is not responding right now. Try again shortly.',
            {
              cause: error,
            },
          );
        }
        lastError = error;
        logger.warn(
          { err: error, guildId, channelId: voiceChannelId, attempt },
          attempt < VOICE_JOIN_ATTEMPTS
            ? 'Voice join failed; clearing the voice state and retrying'
            : 'Voice join failed',
        );
      }
    }

    throw lastError;
  }

  /** Cheap liveness check against the Lavalink REST API. */
  async #isNodeReachable(): Promise<boolean> {
    const scheme = this.#node.secure ? 'https' : 'http';
    try {
      const response = await fetch(`${scheme}://${this.#node.url}/version`, {
        headers: { Authorization: this.#node.auth },
        signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  /** Whether at least one Lavalink node is connected and usable. */
  get isAvailable(): boolean {
    return this.shoukaku.getIdealNode() !== undefined;
  }

  get activePlayerCount(): number {
    return this.#players.size;
  }

  /**
   * Drop the in-process lookup caches; returns how many entries went.
   *
   * For a bot that has had no room for a while: nobody is waiting on a lookup,
   * and every one of these is a cache, so the next request simply refills it —
   * from Redis where a shared tier exists, otherwise from the original source.
   */
  releaseIdleMemory(): number {
    const searches = this.#searchCache.size;
    const resolutions = this.#resolutionCache.size;
    this.#searchCache.clear();
    this.#resolutionCache.clear();
    return (
      searches +
      resolutions +
      this.#queryAliases.clear() +
      clearLocalMetadataCache() +
      clearLocalPlatformLinksCache() +
      clearLocalSpotifySearchCache()
    );
  }

  /**
   * Every room this bot is serving, as plain data.
   *
   * The same facts allocation needs about a player, in a shape that survives a
   * network hop — so one container can answer "what are you doing?" without
   * handing out a live player it cannot serialise.
   */
  get rooms(): readonly RoomState[] {
    return [...this.#players.entries()].map(([guildId, player]) => ({
      guildId,
      voiceChannelId: player.voiceChannelId,
      isPlaying: player.isPlaying,
      hasListeners: player.hasListeners,
      stayConnected: player.stayConnected,
      emptySince: player.emptySince,
    }));
  }

  /**
   * The room this manager is serving in a guild, if any.
   *
   * Autoplay is scoped to a voice channel, not a server, and this manager can
   * only ever hold one channel per guild — so the room is simply the guild
   * plus wherever its player currently is.
   */
  #roomOf(guildId: string): RoomRef | undefined {
    const player = this.#players.get(guildId);
    return player === undefined ? undefined : roomRefOf(guildId, player.voiceChannelId);
  }

  getPlayer(guildId: string): GuildPlayer | undefined {
    return this.#players.get(guildId);
  }

  /**
   * Get the existing player, or join the voice channel and create one.
   *
   * A request from a DIFFERENT channel than the bot occupies is a handover,
   * not a second connection — Discord allows exactly one voice state per
   * (guild, user). {@link decideHandover} decides whether it is allowed; a
   * room with listeners still in it keeps the bot, and the caller gets a
   * `ValidationError` naming the channel.
   */
  async getOrCreatePlayer(options: JoinOptions): Promise<GuildPlayer> {
    // A restart restore is building this guild's player. Wait for it, so this
    // call finds that player instead of racing it into a second voice join.
    const restoring = this.#restoring.get(options.guildId);
    if (restoring !== undefined) await restoring.catch(() => undefined);
    return this.#getOrCreatePlayer(options);
  }

  /** The join itself; the restore calls this directly, the rest go via the guard. */
  async #getOrCreatePlayer(options: JoinOptions): Promise<GuildPlayer> {
    const existing = this.#players.get(options.guildId);
    if (existing !== undefined) {
      const decision = decideHandover({
        currentChannelId: existing.voiceChannelId,
        targetChannelId: options.voiceChannelId,
        listenersInCurrent: this.#listenerCountIn(existing.voiceChannelId),
      });

      if (decision.kind === 'stay') return existing;
      if (decision.kind === 'busy') {
        throw new ValidationError(
          `I'm already playing in <#${existing.voiceChannelId}> for ` +
            `${String(decision.listeners)} listener${decision.listeners === 1 ? '' : 's'}. ` +
            'Join that channel, or wait until it empties out.',
        );
      }

      // The room is empty: park its queue where it can be found again and
      // leave. `destroyPlayer` flushes the queue under the OLD channel's key,
      // which is the whole reason the bot can come back to it later.
      logger.info(
        { guildId: options.guildId, from: existing.voiceChannelId, to: options.voiceChannelId },
        'Handing the bot over to another voice channel',
      );
      // Captured before the teardown: after it there is no player to ask
      // which room is being abandoned.
      const abandoned = roomRefOf(options.guildId, existing.voiceChannelId);
      await this.destroyPlayer(options.guildId);
      // The session ledger describes a room — what played there, who was
      // listening. None of it applies to the channel being entered.
      await this.#autoplaySession?.clear(abandoned.roomId).catch(() => undefined);
    }

    if (!this.isAvailable) {
      throw new UpstreamError('The music server is not available right now. Try again shortly.');
    }

    // Independent reads, so they go out together and the join waits for the
    // slower of the two rather than their sum. The saved queue is read before
    // the player is built so the listener it was following is known at
    // construction rather than assigned a beat later.
    const [settings, saved] = await Promise.all([
      this.#guilds.getSettings(options.guildId),
      options.resumeSavedQueue === false
        ? Promise.resolve(null)
        : this.#savedQueueFor(options.guildId, options.voiceChannelId),
    ]);

    // Persistent controller: the voice channel's own text chat when Discord
    // exposes it to the bot, otherwise the configured music channel. When one
    // exists it replaces per-track announcements (one continuously edited
    // message, never a new message per song).
    if (!this.#controllers.has(options.guildId)) {
      const voiceChat = this.#client.channels.cache.get(options.voiceChannelId);
      const botUserId = this.#client.user?.id;
      const canUseVoiceChat =
        voiceChat?.isVoiceBased() === true &&
        voiceChat.isSendable() &&
        botUserId !== undefined &&
        (voiceChat.permissionsFor(botUserId)?.has(['ViewChannel', 'SendMessages']) ?? false);
      const controllerChannelId = canUseVoiceChat
        ? options.voiceChannelId
        : settings.musicChannelId;
      if (controllerChannelId !== null) {
        this.#controllers.set(
          options.guildId,
          new ControllerMessage(this.#client, options.guildId, controllerChannelId),
        );
      }
    }
    const controllerActive = this.#controllers.has(options.guildId);

    options.onJoinStarted?.();
    const player = await this.#joinVoiceChannel(
      options.guildId,
      options.voiceChannelId,
      options.shardId,
    );
    this.#noteRoomSession(options.guildId);

    const guildPlayer = new GuildPlayer({
      guildId: options.guildId,
      voiceChannelId: options.voiceChannelId,
      textChannelId: options.textChannelId,
      player,
      client: this.#client,
      store: this.#store,
      announce: settings.announceNowPlaying && !controllerActive,
      initialVolume: settings.defaultVolume,
      idleTimeoutSeconds: settings.leaveOnEmptyAfter,
      stayConnected: settings.stayConnected,
      autoplayEnabled: settings.autoplayEnabled,
      autoplayLowWaterMark: getEnv().AUTOPLAY_LOW_WATER_MARK,
      listenerId: options.listenerId ?? saved?.listenerId ?? null,
      autoplayTargetQueueSize: getEnv().AUTOPLAY_TARGET_QUEUE_SIZE,
      onSelfDestruct: async (guildId, reason) => {
        logger.info({ guildId, reason }, 'Player self-destructing');
        await this.destroyPlayer(guildId);
      },
      onVoiceClosed: (guildId, code, reason) => {
        if (decideVoiceClose(code) === 'ignore') return;
        void this.#reconnectVoice(guildId, code, reason);
      },
      onSessionLost: (guildId, { replay }) => this.#rebuildSession(guildId, 'error', replay),
      onAutoplayRequest: (guildId, count) => this.pickAutoplayTracks(guildId, count),
      // The session ledger follows the queue's owner: whose library and
      // dislikes the planner reads is decided here, not by whoever's request
      // happens to be the most recent.
      onListenerChange: (guildId, listenerId) => {
        const room = this.#roomOf(guildId);
        if (room !== undefined) {
          void this.#autoplaySession?.setListener(room.roomId, listenerId).catch(() => undefined);
        }
        // The session's listener is also its host: whoever's request started
        // the music runs the room until the bot leaves.
        if (listenerId !== null) this.sessionDj.setHost(guildId, listenerId);
        logger.info({ event: 'AUTOPLAY_LISTENER', guildId, listenerId }, 'Autoplay listener set');
      },
      // A track actually started: this is the moment it becomes "recently
      // played" in the session ledger (recommended ≠ played — only real
      // playback events move this state), and the moment to warm the buffer
      // so the next top-up is a map lookup rather than a generation pass.
      onTrackStarted: (guildId, track) => {
        const session = this.#autoplaySession;
        const room = this.#roomOf(guildId);
        if (session !== undefined && room !== undefined) {
          void session
            .recordPlayed(room.roomId, this.#sessionEntryOf(track))
            .catch(() => undefined);
          if (track.requestedByName === 'Autoplay') {
            {
              void session.recordOutcome(room.roomId, 'played').catch(() => undefined);
            }
            logger.debug(
              { event: 'RECOMMENDATION_PLAYED', guildId, track: track.title },
              'Autoplay pick started',
            );
          }
        }
        // Warm the buffer from the TASTE ANCHORS, not from whatever happens
        // to be playing. The old seed window here — the current track plus
        // the last few played, origin-blind — was the drift engine: once a
        // batch of recommendations played, they became the seeds, and every
        // subsequent batch orbited the previous one instead of the listener.
        // Anchor seeds come from history (user-originated plays as anchors),
        // with the current track joining as anchor or discounted context
        // according to who chose it. Async and fire-and-forget: the playback
        // path never waits on the history read.
        // Only while autoplay is ON for this room right now (see
        // warmAutoplayBuffer). The flag is read from the player, not the
        // creation-time settings, because /autoplay and the dashboard flip it
        // there. Switching autoplay on mid-track needs no warm-up: the setter
        // kicks an immediate refill and a buffer miss falls back to generating.
        if (this.#autoplay !== undefined) {
          const engine = this.#autoplay;
          void warmAutoplayBuffer({
            engine,
            isAutoplayEnabled: () => this.#players.get(guildId)?.autoplayEnabled === true,
            roomOf: () => this.#roomOf(guildId),
            loadSeeds: () => this.#anchorSeeds(guildId, track),
          });
        }
      },
      // Learning: completions and early skips of autoplay picks are the
      // recommendation outcomes future scoring feeds on.
      onTrackFinished: (guildId, track, outcome) => {
        const session = this.#autoplaySession;
        if (session === undefined || track.requestedByName !== 'Autoplay') return;
        const completed =
          !outcome.skipped && track.durationMs > 0 && outcome.playedMs / track.durationMs >= 0.8;
        const kind = outcome.skipped ? 'skipped' : completed ? 'completed' : null;
        const room = this.#roomOf(guildId);
        if (kind !== null && room !== undefined) {
          void session.recordOutcome(room.roomId, kind).catch(() => undefined);
          logger.debug(
            {
              event: kind === 'skipped' ? 'RECOMMENDATION_SKIPPED' : 'RECOMMENDATION_COMPLETED',
              guildId,
              track: track.title,
            },
            'Autoplay pick finished',
          );
        }
      },
      onFindAlternative: (track, failedSource) => this.findAlternativeSource(track, failedSource),
      onResolvePending: (track) => this.resolvePending(track),
      onResolveLinks: (track) => this.platformLinksFor(track),
      onEvent: (type, state) => {
        // Keep the session's queued-set mirrored on every queue mutation.
        if (type === 'QUEUE_UPDATE' || type === 'QUEUE_CLEAR' || type === 'TRACK_START') {
          this.#syncSessionQueue(options.guildId);
        }
        // A stop empties the queue; picks buffered for the old session would
        // be the wrong music for whatever comes next, and their reservations
        // must be released so the songs are not penalised unheard.
        if (type === 'QUEUE_CLEAR') {
          // Live channel, not the creation-time one: the player can be moved
          // between channels, and the warm-up buffers under the live room.
          const liveRoom = this.#roomOf(options.guildId);
          if (liveRoom !== undefined) this.#autoplay?.clear(liveRoom.roomId);
        }
        // Autoplay switched OFF: whatever a warm-up parked in the buffer will
        // never be drained, so hand its reservations back now instead of
        // locking those songs out until the buffer's TTL. Switching back on
        // simply generates fresh (a buffer miss), so nothing is lost.
        if (type === 'AUTOPLAY_CHANGE' && state !== null && !state.autoplayEnabled) {
          // Live channel, not the creation-time one: the player can be moved
          // between channels, and the warm-up buffers under the live room.
          const liveRoom = this.#roomOf(options.guildId);
          if (liveRoom !== undefined) this.#autoplay?.clear(liveRoom.roomId);
        }
        this.#emitEvent(options.guildId, options.voiceChannelId, type, state);
      },
    });

    this.#players.set(options.guildId, guildPlayer);

    // Who is in the room, before anything can start playing. Without this a
    // player begins life assuming an audience, and a 24/7 restore into an
    // empty channel would start the music before the first voice-state event
    // arrived to say nobody is there.
    guildPlayer.onOccupancyChange(this.#listenerCountIn(options.voiceChannelId) > 0);

    // The room picks up where it left off. Deliberately before the first
    // event goes out, so the dashboard's opening snapshot already has the
    // restored list rather than an empty player it has to correct.
    if (saved !== null) {
      guildPlayer.queue.restore(saved.tracks, saved.currentIndex, saved.loopMode);
      this.#syncSessionQueue(options.guildId);
      if (saved.listenerId !== null) {
        void this.#autoplaySession
          ?.setListener(options.guildId, saved.listenerId)
          .catch(() => undefined);
      }
      this.#resumeNotices.set(options.guildId, {
        voiceChannelId: options.voiceChannelId,
        trackCount: saved.tracks.length,
      });
      logger.info(
        {
          guildId: options.guildId,
          channelId: options.voiceChannelId,
          tracks: saved.tracks.length,
        },
        'Resumed the queue this channel was left with',
      );
    }

    this.#emitEvent(
      options.guildId,
      options.voiceChannelId,
      'PLAYER_CONNECT',
      guildPlayer.snapshot(),
    );

    logger.info({ guildId: options.guildId, channelId: options.voiceChannelId }, 'Player created');
    return guildPlayer;
  }

  /**
   * The queue a voice channel was left with, if it is worth bringing back.
   *
   * Never throws: a database that cannot answer means the room starts empty,
   * which is exactly what happened before channels had memories at all.
   */
  async #savedQueueFor(guildId: string, voiceChannelId: string): Promise<PersistedQueue | null> {
    try {
      const saved = await this.#store.loadPersisted(guildId, voiceChannelId);
      if (saved === null) return null;

      const age = Date.now() - saved.savedAt.getTime();
      if (age > QUEUE_RESUME_WINDOW_MS) {
        logger.debug(
          { guildId, voiceChannelId, ageMinutes: Math.round(age / 60_000) },
          'Saved queue is too old to resume; starting this channel clean',
        );
        return null;
      }
      return saved;
    } catch (error) {
      logger.warn({ err: error, guildId, voiceChannelId }, 'Reading a saved queue failed');
      return null;
    }
  }

  /**
   * What the last join brought back, consumed once.
   *
   * A command that joins asks for this so it can tell the room "your queue is
   * back" instead of leaving twelve unexplained songs sitting above the one
   * that was actually requested.
   */
  takeResumeNotice(guildId: string): ResumeNotice | null {
    const notice = this.#resumeNotices.get(guildId);
    if (notice === undefined) return null;
    this.#resumeNotices.delete(guildId);
    return notice;
  }

  /** Non-bot members currently in a voice channel; 0 when it cannot be read. */
  #listenerCountIn(voiceChannelId: string): number {
    const channel = this.#client.channels.cache.get(voiceChannelId);
    if (channel?.isVoiceBased() !== true) return 0;
    return channel.members.filter((member) => !member.user.bot).size;
  }

  /**
   * The same recording from a provider other than the one that just failed.
   *
   * Streams die for reasons that are provider-specific — YouTube refuses
   * label-owned music to anonymous clients, a SoundCloud upload gets taken
   * down — and until this existed that turned into "skipping" even when the
   * song was sitting on the other provider.
   *
   * The failed provider is read from `playbackSource`, not `source`: a track
   * the metadata layer identified displays as Spotify while its audio came from
   * SoundCloud or YouTube, and flipping away from "spotify" would pick a
   * provider at random. Metadata sources are never a target — they cannot
   * supply audio at all — so only the underlying stream is swapped and the
   * listener-facing identity stays exactly where it was.
   *
   * The replacement goes through the full matcher, not a bare search: the
   * fallback provider returns *something* for any query, and a remix or a
   * different song by the same artist is worse than admitting defeat.
   */
  async findAlternativeSource(
    track: QueuedTrack,
    failedSource: MusicSource,
  ): Promise<QueuedTrack | null> {
    const node = this.shoukaku.getIdealNode();
    if (node === undefined) return null;

    const failed = playbackSourceOf({
      source: failedSource,
      ...(track.playbackSource === undefined ? {} : { playbackSource: track.playbackSource }),
    });
    const alternative: PlaybackProvider = failed === 'soundcloud' ? 'youtube' : 'soundcloud';
    // The only alternative to a failed YouTube stream is SoundCloud; while it
    // is disabled there is nothing to try, and no scsearch: may be sent.
    if (alternative === 'soundcloud' && !getResolutionSettings().soundcloudEnabled) return null;

    // Everything already known about the track becomes the canonical identity
    // the alternative is held to — including the runtime, which is the signal
    // that stops a fifteen-minute "full album" upload standing in for a song.
    const wanted = canonicalTrack({
      title: track.title,
      artist: track.author,
      durationMs: track.durationMs,
      provider:
        track.source === 'youtube' || track.source === 'soundcloud' ? 'query' : track.source,
      url: track.uri,
      artworkUrl: track.artworkUrl,
    });

    const resolved = await this.#resolvePlayable(node, wanted, {
      preference: alternative,
      bypassCache: true,
    }).catch((error: unknown) => {
      logger.debug({ err: error, title: track.title, provider: alternative }, 'Re-source failed');
      return null;
    });
    if (resolved === null) return null;

    const replacement = fromLavalinkTrack(resolved.candidate.track, {
      id: track.requestedById,
      name: track.requestedByName,
    });
    return {
      ...replacement,
      // Keep the listener-facing identity of the track they queued; only the
      // stream behind it changed.
      title: track.title,
      author: track.author,
      source: track.source,
      playbackSource: resolved.provider,
      artworkUrl: track.artworkUrl ?? replacement.artworkUrl,
      ...(track.origin === undefined ? {} : { origin: track.origin }),
    };
  }

  /** Cross-platform "listen on" links for a track. */
  async platformLinksFor(track: QueuedTrack): Promise<PlatformLinks> {
    const node = this.shoukaku.getIdealNode();
    return resolvePlatformLinks(
      track,
      async (prefixed) => {
        if (node === undefined) return null;
        const response = await this.#loadIdentifier(node, prefixed);
        if (response?.loadType !== LoadType.SEARCH) return null;
        return response.data[0]?.info.uri ?? null;
      },
      { soundcloudEnabled: getResolutionSettings().soundcloudEnabled },
    );
  }

  /**
   * The one place this manager asks Lavalink to resolve an identifier.
   *
   * Policy: while `SOUNDCLOUD_ENABLED` is off the bot never sends a `scsearch:`
   * query (every one failed in production and only added load). Individual call
   * sites already avoid building one, but a single missed site — the now-playing
   * "listen on" links did exactly that — silently breaks the policy, so the rule
   * is enforced here, where no caller can bypass it. A refused search answers
   * `undefined`, which every caller already treats as "no matches".
   */
  async #loadIdentifier(node: Node, identifier: string): Promise<LavalinkResponse | undefined> {
    if (isSoundcloudSearchIdentifier(identifier) && !getResolutionSettings().soundcloudEnabled) {
      if (!this.#warnedSoundcloudRefusal) {
        this.#warnedSoundcloudRefusal = true;
        logger.warn(
          { identifier },
          'Refused a scsearch: lookup while SoundCloud is disabled (logged once)',
        );
      }
      return undefined;
    }
    return node.rest.resolve(identifier);
  }

  #warnedSoundcloudRefusal = false;

  /**
   * Attach the recommendation-backed autoplay engine.
   *
   * Called once at boot when the AI stack is configured. Also hands the
   * orchestrator the resolver it needs, which is the only direction the
   * dependency runs in — the AI layer never imports the player.
   */
  attachAutoplay(
    engine: AutoplayEngine,
    orchestrator: MusicOrchestrator,
    planner?: AutoplayPlanner,
  ): void {
    this.#autoplay = engine;
    this.#planner = planner;
    this.#autoplaySession = engine.session;
    orchestrator.setResolver(async (candidate) => this.resolveCandidate(candidate));
    // The planner chooses canonical songs; this is where they become audio.
    // Two resolvers because the planner's two pools carry different evidence:
    // a known song has a runtime and a catalogue URL, a discovery has a name.
    planner?.setResolvers({
      // Resolution is bot-agnostic — Lavalink does not care which session
      // asks — but it must run on THIS manager's node, and this planner only
      // ever serves this manager's rooms, so the room is not needed here.
      resolveKnown: async (_room, candidate) => this.resolveKnown(candidate),
      resolveDiscovery: async (_room, candidate) => this.resolveCandidate(candidate),
      // The planner is handed a ledger of remembered listeners; only this
      // layer can say which of them are still in the room. Answered from the
      // room's own channel, so a bot that has since moved cannot report the
      // wrong audience.
      presentListeners: (room, listenerIds) => this.#listenersInVoice(room, listenerIds),
    });
  }

  /**
   * The remembered listeners who are actually in the bot's voice channel.
   *
   * Personalisation has to follow people, not rows. The session ledger keeps
   * every requester and the persisted session owner, and in a guild running
   * 24/7 that memory outlives everyone leaving the channel — so autoplay went
   * on building a radio for someone who was no longer there. That is not just
   * stale: a person's library, dislikes and profile travel with them, so an
   * empty channel here was being tuned to what its absent owner was listening
   * to in a completely different server.
   *
   * Fails open. A channel the cache cannot resolve returns the ids unchanged,
   * because silently de-personalising a live session is worse than trusting a
   * ledger for one generation pass.
   */
  #listenersInVoice(room: RoomRef, listenerIds: readonly string[]): readonly string[] {
    if (listenerIds.length === 0) return listenerIds;

    const channel = this.#client.channels.cache.get(room.voiceChannelId);
    if (channel?.isVoiceBased() !== true) return listenerIds;

    // `members` is derived from voice states, which the GuildVoiceStates
    // intent keeps current — this is the live occupancy of the channel, not a
    // message-cache artefact.
    const present = channel.members;
    const inRoom = listenerIds.filter((id) => present.has(id));
    if (inRoom.length !== listenerIds.length) {
      logger.debug(
        { roomId: room.roomId, remembered: listenerIds.length, present: inRoom.length },
        'Autoplay listeners narrowed to the voice channel',
      );
    }
    return inRoom;
  }

  /** A queue/history track as the session store sees it. */
  #sessionEntryOf(track: {
    readonly title: string;
    readonly author: string;
    readonly identifier: string;
    readonly sourceKey?: string;
    readonly requestedById?: string;
    readonly requestedByName?: string;
    readonly origin?: QueuedTrack['origin'];
    readonly autoplayKind?: QueuedTrack['autoplayKind'];
  }): SessionEntry {
    const identity = identityOf(track.author, track.title);
    const origin =
      track.requestedByName === undefined
        ? undefined
        : trackOrigin({
            requestedByName: track.requestedByName,
            ...(track.origin === undefined ? {} : { origin: track.origin }),
          });
    return {
      key: identity.key,
      identifier: track.identifier,
      artistKey: identity.artistKey,
      // Who put it on and, for autoplay's own picks, which pool it came from.
      // The planner reads these back to continue the familiar/discovery
      // rhythm across batches and to know whose library to draw from.
      ...(origin === undefined ? {} : { origin }),
      ...(track.autoplayKind === undefined ? {} : { kind: track.autoplayKind }),
      ...(origin === 'user' && track.requestedById !== undefined
        ? { requestedById: track.requestedById }
        : {}),
      // A recommended track is known under two spellings: the YouTube upload
      // (computed above) and the Last.fm candidate it was picked as. Session
      // state carries both so the exclusion layer matches either vocabulary.
      ...(track.sourceKey === undefined || track.sourceKey === identity.key
        ? {}
        : { altKey: track.sourceKey }),
    };
  }

  /**
   * Mirror a room's live queue (current track included) into the session
   * store. Called on every queue mutation, so the recommendation pipeline's
   * "already queued" exclusion can never drift from the real queue — and so
   * one channel's queue never excludes songs from another's.
   */
  #syncSessionQueue(guildId: string): void {
    const session = this.#autoplaySession;
    if (session === undefined) return;
    const player = this.#players.get(guildId);
    const room = this.#roomOf(guildId);
    const entries =
      player === undefined
        ? []
        : [
            ...(player.queue.current === null ? [] : [player.queue.current]),
            ...player.queue.upcoming,
          ].map((track) => this.#sessionEntryOf(track));
    // No player means no room; there is nothing to mirror and nowhere to
    // mirror it to.
    if (room !== undefined) void session.syncQueue(room.roomId, entries).catch(() => undefined);
  }

  /**
   * Turn a recommended `artist — title` into something Lavalink can play.
   *
   * Runs the same matcher as a user request, so the vetoes that keep movie
   * scenes and reaction videos out of `/play` keep them out of autoplay too —
   * previously this took whichever result came back first and applied a much
   * weaker plausibility check.
   *
   * Two deliberate differences from the user-request path:
   *
   *   - **Duration is unknown.** A recommendation is a title and an artist,
   *     nothing more, so the single largest positive signal is unavailable and
   *     every score lands correspondingly lower. `AUTOPLAY_WEIGHTS` moves the
   *     threshold with it; the vetoes and filters are unchanged.
   *   - **The same provider order as a user request.** The configured order
   *     (SoundCloud only when enabled), HTTP untouched. The recommendation engine
   *     never names a provider; it hands over a song and this decides where
   *     the audio comes from. (This once pinned YouTube so the mix fallback
   *     had video ids to seed from; that fallback is the last resort now and
   *     not worth playing every recommendation from the noisier catalogue.)
   */
  async resolveCandidate(candidate: {
    readonly title: string;
    readonly artist: string;
  }): Promise<QueuedTrack | null> {
    const node = this.shoukaku.getIdealNode();
    if (node === undefined) return null;

    const wanted = canonicalTrack({
      title: candidate.title,
      artist: candidate.artist,
      // Zero, not a guess: the matcher reads a non-positive runtime as "nothing
      // to compare" and skips the duration signal rather than scoring against a
      // fabricated one.
      durationMs: 0,
      provider: 'query',
    });

    const resolved = await resolvePlayback<LavalinkCandidate>(wanted, this.#providerSearch(node), {
      order: getResolutionSettings().order,
      weights: { youtube: AUTOPLAY_WEIGHTS, soundcloud: AUTOPLAY_WEIGHTS },
      duration: getResolutionSettings().duration,
      officialChannelTokens: getResolutionSettings().officialChannelTokens,
      // No resolution cache: this resolves under the low autoplay accept bar
      // with a duration-less `query` identity. Caching it would make a loose
      // match THE answer for a later /play of the same text, and with the
      // shared tier it would spread to every container for hours.
    }).then(({ result }) => result);
    if (resolved === null) return null;

    const track: QueuedTrack = {
      ...fromLavalinkTrack(resolved.candidate.track, {
        id: this.#client.user?.id ?? '0',
        name: 'Autoplay',
      }),
      playbackSource: resolved.provider,
      // Recommendation-generated: history and future generations must treat
      // this play as context, never as user taste.
      origin: 'autoplay',
    };

    // Live streams and radio rips are not songs; long uploads are usually full
    // albums or hour-long mixes that would swallow the queue. The matcher
    // cannot apply this itself — with no canonical runtime it has nothing to
    // compare against — so autoplay keeps its own absolute bounds.
    if (track.isStream) return null;
    if (track.durationMs < 60_000 || track.durationMs > 900_000) return null;

    return track;
  }

  /**
   * Turn a song the listener already knows into something playable.
   *
   * Known songs come from the library, playlists and history, and those rows
   * carry what a bare recommendation lacks: a canonical runtime, and often
   * the catalogue URL and the title exactly as the catalogue spelled it. That
   * is the full evidence a user request has, so the match runs under the
   * ordinary weights and the ordinary SoundCloud → YouTube order — the stored
   * Lavalink blob and identifier are NOT replayed, because both go stale.
   *
   * Returns null when no provider has a confident match; the planner then
   * tries its next candidate rather than playing a doubtful upload.
   */
  async resolveKnown(candidate: FamiliarCandidate): Promise<QueuedTrack | null> {
    const node = this.shoukaku.getIdealNode();
    if (node === undefined) return null;

    const isCatalogue = candidate.source === 'spotify' || candidate.source === 'deezer';
    const wanted = canonicalTrack({
      title: candidate.title,
      artist: candidate.artist,
      durationMs: candidate.durationMs,
      provider: isCatalogue ? candidate.source : 'query',
      // Only a catalogue page is a canonical URL. A YouTube or SoundCloud
      // page is where the audio once came from, not what the song is.
      url: isCatalogue ? candidate.uri : null,
      artworkUrl: candidate.artworkUrl,
    });

    const resolved = await this.#resolvePlayable(node, wanted, {
      // No runtime on the row means the duration signal is unavailable, and
      // the autoplay threshold is the honest bar for that case — but a match
      // accepted under that lower bar must not be cached as THE answer for a
      // later /play of the same song.
      ...(candidate.durationMs > 0
        ? {}
        : { acceptScore: AUTOPLAY_WEIGHTS.acceptScore, bypassCache: true }),
    });
    if (resolved === null) return null;

    const track: QueuedTrack = {
      ...fromLavalinkTrack(resolved.candidate.track, {
        id: this.#client.user?.id ?? '0',
        name: 'Autoplay',
      }),
      // The listener knows this song by the stored identity, not by whatever
      // the upload is titled.
      title: candidate.title,
      author: candidate.artist,
      artworkUrl: candidate.artworkUrl ?? resolved.candidate.track.info.artworkUrl ?? null,
      uri: isCatalogue ? candidate.uri : (resolved.candidate.track.info.uri ?? candidate.uri),
      source: isCatalogue ? candidate.source : resolved.provider,
      playbackSource: resolved.provider,
      origin: 'autoplay',
    };

    if (track.isStream) return null;
    if (track.durationMs < 60_000 || track.durationMs > 900_000) return null;
    return track;
  }

  /**
   * An explicit "not like": remember it, and make sure the song is gone from
   * everywhere it could come back from — the queue, the prefetch buffer, and
   * the session's exclusion set — under its canonical identity, so the same
   * recording cannot return through another provider.
   *
   * Persistence is the caller's (the dislikes service) responsibility; this
   * is the live-player half. Skipping the currently playing track is left to
   * the caller too, because it is a voice action with its own permissions.
   */
  applyDislike(
    guildId: string,
    track: Pick<QueuedTrack, 'title' | 'author' | 'sourceKey'> | { readonly trackKey: string },
  ): {
    readonly key: string;
    readonly removedFromQueue: number;
    readonly evictedFromBuffer: number;
  } {
    // Callers arrive with either a queued track (Discord) or just the
    // canonical key (the dashboard, which only has the snapshot). Both
    // spellings of a queued song count: the upload's and, for a
    // recommendation, the candidate's it was picked as.
    const primaryKey =
      'trackKey' in track ? track.trackKey : identityOf(track.author, track.title).key;
    const keys = new Set([
      primaryKey,
      ...('trackKey' in track || track.sourceKey === undefined ? [] : [track.sourceKey]),
    ]);

    const player = this.#players.get(guildId);
    const removed =
      player === undefined
        ? []
        : player.removeUpcomingWhere((queued) => {
            const queuedIdentity = identityOf(queued.author, queued.title);
            return (
              keys.has(queuedIdentity.key) ||
              (queued.sourceKey !== undefined && keys.has(queued.sourceKey))
            );
          });
    // The removed uploads' own spellings join the exclusion so the session
    // recognises the song under every vocabulary it has been seen in.
    for (const gone of removed) {
      keys.add(identityOf(gone.author, gone.title).key);
      if (gone.sourceKey !== undefined) keys.add(gone.sourceKey);
    }

    const room = this.#roomOf(guildId);
    const evicted = room === undefined ? 0 : (this.#autoplay?.evict(room.roomId, keys) ?? 0);
    if (room !== undefined) {
      void this.#autoplaySession?.recordDisliked(room.roomId, [...keys]).catch(() => undefined);
    }

    logger.info(
      {
        event: 'AUTOPLAY_DISLIKE',
        guildId,
        track: 'trackKey' in track ? track.trackKey : `${track.author} — ${track.title}`,
        key: primaryKey,
        removedFromQueue: removed.length,
        evictedFromBuffer: evicted,
      },
      'Track disliked; removed from future autoplay',
    );
    return { key: primaryKey, removedFromQueue: removed.length, evictedFromBuffer: evicted };
  }

  /**
   * Whether a person has a say in a guild's live session: its primary
   * listener, or somebody whose request is in the queue. Gates the live half
   * of a dashboard dislike, which arrives with nothing but a guild id.
   */
  isSessionListener(guildId: string, discordId: string): boolean {
    const player = this.#players.get(guildId);
    if (player === undefined) return false;
    if (player.listenerId === discordId) return true;
    return player.queue.tracks.some(
      (track) => trackOrigin(track) === 'user' && track.requestedById === discordId,
    );
  }

  /** A dislike withdrawn: the session mirror must stop excluding the song. */
  forgetDislike(guildId: string, trackKey: string): void {
    const room = this.#roomOf(guildId);
    if (room !== undefined) {
      void this.#autoplaySession?.forgetDisliked(room.roomId, [trackKey]).catch(() => undefined);
    }
    logger.info({ event: 'AUTOPLAY_UNDISLIKE', guildId, key: trackKey }, 'Dislike withdrawn');
  }

  /** Drop this room's prefetched autoplay buffer — on stop or disconnect. */
  clearAutoplayBuffer(guildId: string): void {
    const room = this.#roomOf(guildId);
    if (room !== undefined) this.#autoplay?.clear(room.roomId);
  }

  /**
   * Anchor-based seeds for one guild, optionally with the track that just
   * started prepended (it is not in history yet — its row is written when it
   * ends). One indexed query; the anchor selection itself is pure.
   */
  async #anchorSeeds(guildId: string, current?: QueuedTrack): Promise<readonly TrackSeed[]> {
    const history = await this.#store.recentHistory(
      guildId,
      40,
      this.#players.get(guildId)?.voiceChannelId,
    );
    const entries: AnchorHistoryEntry[] = [
      ...(current === undefined
        ? []
        : [
            {
              title: current.title,
              author: current.author,
              identifier: current.identifier,
              origin: trackOrigin(current),
              skipped: false,
            },
          ]),
      ...history,
    ];
    return selectAutoplaySeeds(entries);
  }

  /**
   * One Lavalink search, whole result list, cached.
   *
   * Capped at {@link SEARCH_CANDIDATE_LIMIT}: YouTube's relevance ordering is
   * poor at picking the release but perfectly good at keeping it near the top,
   * so scoring the tail costs work without changing outcomes.
   */
  async #searchMany(
    node: Node,
    query: string,
    source: 'youtube' | 'soundcloud' = 'youtube',
  ): Promise<readonly LavalinkTrack[]> {
    // The prefix is part of the key: the same title on SoundCloud and YouTube
    // are different recordings, and a shared key would serve one for the other.
    const prefixed = buildSearchQuery(query, source);
    const cached = this.#searchCache.get(prefixed);
    if (cached !== undefined) {
      if (cached.expiresAt > Date.now()) return cached.candidates;
      this.#searchCache.delete(prefixed);
    }

    // Another container (or this one before a restart) may already have paid
    // for this search. The read is time-bounded, so a slow Redis costs less
    // than the Lavalink round trip it is trying to skip.
    const sharedKey = sharedCacheKey('search', prefixed);
    const shared = await this.#sharedCache?.read(sharedKey, (raw) => parseLavalinkTracks(raw));
    if (shared !== undefined) {
      const candidates = shared.value.slice(0, SEARCH_CANDIDATE_LIMIT);
      this.#rememberSearch(prefixed, candidates, shared.expiresAt);
      return candidates;
    }

    const response = await this.#loadIdentifier(node, prefixed);
    if (response?.loadType !== LoadType.SEARCH) return [];
    const candidates = response.data.slice(0, SEARCH_CANDIDATE_LIMIT);

    this.#rememberSearch(prefixed, candidates, Date.now() + SEARCH_CACHE_TTL_MS);
    this.#sharedCache?.write(sharedKey, candidates, SEARCH_CACHE_TTL_MS);
    return candidates;
  }

  #rememberSearch(prefixed: string, candidates: readonly LavalinkTrack[], expiresAt: number): void {
    if (this.#searchCache.size >= SEARCH_CACHE_MAX_ENTRIES) {
      const oldest = this.#searchCache.keys().next();
      if (!(oldest.done ?? false)) this.#searchCache.delete(oldest.value);
    }
    this.#searchCache.set(prefixed, { candidates, expiresAt });
  }

  /**
   * Search one playback provider, bound to a node.
   *
   * This is the seam the resolver is built around: it knows how to ask
   * Lavalink and nothing about which provider should be asked first or what
   * makes an answer acceptable. Both of those live in `playback-resolver.ts`,
   * where the canonical track is in scope.
   */
  #providerSearch(
    node: Node,
  ): (query: string, provider: PlaybackProvider) => Promise<readonly LavalinkCandidate[]> {
    return async (query, provider) => {
      const results = await this.#searchMany(node, query, provider);
      return results.map((track) => toCandidate(track));
    };
  }

  /**
   * The best playable upload for one canonical recording — walking the
   * configured provider order (YouTube first by default; SoundCloud only when
   * `SOUNDCLOUD_ENABLED` is on).
   *
   * All of the policy lives in {@link resolvePlayback}; this only supplies the
   * node-bound search, the configured weights and the cache. A null return is a
   * real answer and means every provider was asked and none of them produced a
   * candidate worth playing. An explicit SoundCloud pin while SoundCloud is
   * disabled also returns null, without searching anything.
   */
  async #resolvePlayable(
    node: Node,
    wanted: CanonicalTrack,
    options: {
      readonly preference?: PlaybackPreference;
      readonly requestedVariants?: ReadonlySet<string> | undefined;
      readonly acceptScore?: number | undefined;
      /**
       * Skip the resolution cache entirely. Set by stream recovery, which is by
       * definition reacting to a result that turned out to be unplayable:
       * reading the cache could hand back the dead entry, and writing to it
       * would publish a recovery pick as the canonical answer for every future
       * request.
       */
      readonly bypassCache?: boolean;
      /**
       * A search for this same recording that is already running — see
       * `#startSpeculativeSearch`. Handed to the resolver as a seed; only the
       * free-text `/play` path ever sets it. The resolver uses it only to
       * answer early with a confident clean-audio winner and otherwise ignores
       * it entirely (see `ResolveOptions.seed`).
       */
      readonly seed?: ResolveSeed | undefined;
    } = {},
  ): Promise<ResolvedPlayback<LavalinkCandidate> | null> {
    const settings = getResolutionSettings();
    const preference = options.preference ?? 'auto';
    const order = providerOrderFor(preference, settings);
    // Nothing to search (an explicit SoundCloud pin while it is disabled). An
    // explicit pin never silently falls through to YouTube.
    if (order.length === 0) return null;
    const { result } = await resolvePlayback<LavalinkCandidate>(
      wanted,
      this.#providerSearch(node),
      {
        // An explicitly chosen source pins the walk to that one provider; there
        // is no silent fall-through to somewhere the user did not ask for.
        order,
        weights: settings.weights,
        duration: settings.duration,
        officialChannelTokens: settings.officialChannelTokens,
        requestedVariants: options.requestedVariants,
        acceptScore: options.acceptScore,
        seed: options.seed,
        ...(options.bypassCache === true ? {} : { cache: this.#resolutionCache }),
      },
    );
    return result;
  }

  /**
   * Turn one canonical recording into a queueable track.
   *
   * The metadata provider's identity is what the listener sees — title, artist,
   * artwork and, crucially, the URL — while the playback provider supplies only
   * the audio. A SoundCloud page must never become the public URL of a Spotify
   * track, and the display source must not change just because the stream came
   * from somewhere else. `playbackSource` records where the audio actually came
   * from, which is what the re-source path needs when a stream later dies.
   */
  #queuedFromResolution(
    resolved: ResolvedPlayback<LavalinkCandidate>,
    wanted: CanonicalTrack,
    requestedBy: { readonly id: string; readonly name: string },
    displaySource: MusicSource,
  ): QueuedTrack {
    const track = fromLavalinkTrack(resolved.candidate.track, requestedBy);
    return {
      ...track,
      title: wanted.title,
      author: joinedArtists(wanted),
      artworkUrl: wanted.artworkUrl ?? track.artworkUrl,
      uri: wanted.url ?? track.uri,
      source: displaySource,
      playbackSource: resolved.provider,
    };
  }

  /**
   * Map canonical metadata to playable matches, batch by batch.
   *
   * Work is done in batches of `SPOTIFY_RESOLVE_CONCURRENCY`: parallel within a
   * batch for throughput, batch-by-batch so `onBatch` receives tracks in queue
   * order and the queue grows while the earlier tracks are already playing.
   *
   * A track that no provider can match confidently is simply absent from the
   * batch. That is deliberate: a collection resolving 47 of 50 songs correctly
   * is a better outcome than 50 of 50 where three are the wrong recording.
   */
  async #matchSpotifyTracks(
    metadata: readonly SpotifyTrackMeta[],
    requestedBy: { readonly id: string; readonly name: string },
    onBatch?: (tracks: readonly QueuedTrack[]) => Promise<void>,
    preference: PlaybackPreference = 'auto',
    /**
     * A speculative search for the typed text; see {@link ResolveSeed}. Only
     * valid for a single-track batch: the search was for one recording, and
     * handing it to every track of a larger batch would pool unrelated results
     * into each of their rankings.
     */
    seed?: ResolveSeed,
  ): Promise<void> {
    if (metadata.length === 0) return;

    const node = this.shoukaku.getIdealNode();
    if (node === undefined) {
      throw new UpstreamError('The music server is not available right now. Try again shortly.');
    }

    const startedAt = Date.now();
    const batchSize = Math.max(1, getEnv().SPOTIFY_RESOLVE_CONCURRENCY);
    let resolvedCount = 0;
    const perProvider = new Map<PlaybackProvider, number>();

    for (let offset = 0; offset < metadata.length; offset += batchSize) {
      const batch = metadata.slice(offset, offset + batchSize);
      const matched = await Promise.all(
        batch.map(async (meta): Promise<QueuedTrack | null> => {
          const wanted = canonicalFromSpotify(meta);
          try {
            const resolved = await this.#resolvePlayable(node, wanted, { preference, seed });
            if (resolved === null) return null;
            perProvider.set(resolved.provider, (perProvider.get(resolved.provider) ?? 0) + 1);
            return this.#queuedFromResolution(resolved, wanted, requestedBy, 'spotify');
          } catch (error) {
            logger.debug({ err: error, title: meta.title }, 'Spotify track match failed');
            return null;
          }
        }),
      );

      const tracks = matched.flatMap((track) => (track === null ? [] : [track]));
      resolvedCount += tracks.length;
      if (tracks.length > 0 && onBatch !== undefined) await onBatch(tracks);
    }

    logger.info(
      {
        sourceTracks: metadata.length,
        resolved: resolvedCount,
        failed: metadata.length - resolvedCount,
        // Which provider actually carried the collection. A sudden swing toward
        // YouTube is the first sign SoundCloud coverage or search has degraded.
        fromSoundcloud: perProvider.get('soundcloud') ?? 0,
        fromYoutube: perProvider.get('youtube') ?? 0,
        durationMs: Date.now() - startedAt,
        batchSize,
      },
      'Canonical → playback resolution complete',
    );
  }

  /**
   * Resolve a Spotify URL into something playable *now*, plus a continuation.
   *
   * Only the smallest prefix that yields a playable track is awaited here — a
   * large collection would otherwise put its entire metadata paging and one
   * search per track in front of the first note. Everything else is handed
   * back as {@link SpotifyExpansion} for the caller to drain after replying.
   */
  async #resolveSpotify(
    url: string,
    requestedBy: { readonly id: string; readonly name: string },
    preference: PlaybackPreference = 'auto',
    /** The metadata, when a search already returned it; otherwise fetched. */
    known?: SpotifyResolution,
    /**
     * A search already started for the typed text, used only when `known` is a
     * single track: albums, playlists and artists resolve other recordings, so
     * the text's search results say nothing about them.
     */
    seed?: ResolveSeed,
  ): Promise<ResolveResult> {
    if (this.shoukaku.getIdealNode() === undefined) {
      throw new UpstreamError('The music server is not available right now. Try again shortly.');
    }

    const metadataStartedAt = Date.now();
    const resolution = known ?? (await resolveSpotifyUrl(url, requestedBy.id, this.#spotify));
    logger.info(
      {
        firstPageTracks: resolution.tracks.length,
        paged: resolution.more !== undefined,
        durationMs: Date.now() - metadataStartedAt,
        fromSearch: known !== undefined,
      },
      'Spotify metadata fetch complete',
    );
    const firstPage = resolution.tracks;
    if (firstPage.length === 0 && resolution.more === undefined) {
      throw new NotFoundError('That Spotify link contains no playable tracks.');
    }

    const batchSize = Math.max(1, getEnv().SPOTIFY_RESOLVE_CONCURRENCY);
    // A collection that continues beyond this page starts on its first track;
    // one that fits in a single batch resolves fully for the same wall clock.
    const hasMore = resolution.more !== undefined || firstPage.length > batchSize;
    const headTracks: QueuedTrack[] = [];
    const collect = (tracks: readonly QueuedTrack[]): Promise<void> => {
      headTracks.push(...tracks);
      return Promise.resolve();
    };

    let consumed = hasMore ? Math.min(1, firstPage.length) : firstPage.length;
    await this.#matchSpotifyTracks(
      firstPage.slice(0, consumed),
      requestedBy,
      collect,
      preference,
      seed,
    );
    // The very first track can be unmatchable; widen until something plays.
    while (headTracks.length === 0 && consumed < firstPage.length) {
      const batch = firstPage.slice(consumed, consumed + batchSize);
      await this.#matchSpotifyTracks(batch, requestedBy, collect, preference);
      consumed += batch.length;
    }

    // Songs passed over while looking for the first one that plays.
    const matched = new Set(headTracks.map((track) => track.uri));
    const unmatched = firstPage
      .slice(0, consumed)
      .filter((song) => !matched.has(song.spotifyUrl))
      .map(({ title, artist }) => ({ title, artist, reason: LEFT_OUT.noMatch }));

    const pending = firstPage.slice(consumed);
    const pinned = preference === 'auto' ? undefined : preference;
    const leftOut: LeftOutSong[] = [...unmatched, ...(resolution.leftOut ?? [])];
    const expansion: SpotifyExpansion = {
      run: async (onTracks) => {
        let queued = 0;
        const queueByName = async (songs: readonly SpotifyTrackMeta[]): Promise<void> => {
          for (let at = 0; at < songs.length; at += NAME_BATCH_SIZE) {
            const batch = songs.slice(at, at + NAME_BATCH_SIZE);
            await onTracks(batch.map((song) => pendingFromSpotify(song, requestedBy, pinned)));
            queued += batch.length;
          }
        };
        // Start the remaining pages before queueing what we already have.
        const morePages = resolution.more?.();
        // Awaited below; this only keeps a paging failure from surfacing as an
        // unhandled rejection if the queueing ahead of it throws first.
        morePages?.catch(() => undefined);
        await queueByName(pending);
        if (morePages !== undefined) await queueByName(await morePages);
        leftOut.splice(0, leftOut.length, ...unmatched, ...(resolution.leftOut ?? []));
        return queued;
      },
    };
    const background =
      pending.length === 0 && resolution.more === undefined ? undefined : expansion;

    if (headTracks.length === 0) {
      // Nothing on the first page matched. Drain the continuation inline rather
      // than reporting a failure the caller could have played through.
      if (background !== undefined) {
        const drained: QueuedTrack[] = [];
        await background.run((tracks) => {
          drained.push(...tracks);
          return Promise.resolve();
        });
        if (drained.length > 0) {
          return { tracks: drained, playlistName: resolution.collectionName, leftOut };
        }
      }
      throw new NotFoundError('No playable matches found for that Spotify link.');
    }

    const truncated = resolution.truncated ?? false;
    return background === undefined
      ? { tracks: headTracks, playlistName: resolution.collectionName, truncated, leftOut }
      : {
          tracks: headTracks,
          playlistName: resolution.collectionName,
          background,
          truncated,
          leftOut,
        };
  }

  /**
   * Find the audio for a song that was queued by name; see `isPending`.
   *
   * The match keeps the song's catalogue identity, exactly as if it had been
   * asked for on its own. Null when no provider has a confident match.
   */
  async resolvePending(track: QueuedTrack): Promise<QueuedTrack | null> {
    const requestedBy = { id: track.requestedById, name: track.requestedByName };
    let found: QueuedTrack | null;
    if (track.source === 'spotify') {
      const node = this.shoukaku.getIdealNode();
      if (node === undefined) {
        throw new UpstreamError('The music server is not available right now. Try again shortly.');
      }
      const wanted = canonicalFromSpotify(await this.#metadataOfPending(track));
      const resolved = await this.#resolvePlayable(node, wanted, {
        preference: track.match?.preference ?? 'auto',
      });
      found =
        resolved === null
          ? null
          : this.#queuedFromResolution(resolved, wanted, requestedBy, 'spotify');
    } else {
      // Saved from a provider that plays its own links, so the link is the song.
      const query = track.uri ?? `${track.title} ${track.author}`;
      try {
        found = (await this.resolve(query, requestedBy)).tracks[0] ?? null;
      } catch (error) {
        if (!(error instanceof NotFoundError)) throw error;
        found = null;
      }
    }
    if (found === null) return null;
    return { ...found, ...(track.origin === undefined ? {} : { origin: track.origin }) };
  }

  /**
   * What to search for. A song from a saved playlist (or a restored queue) has
   * no ISRC or album, which decide between two versions of a song, so its
   * Spotify page is read first. What was saved is enough when that fails.
   */
  async #metadataOfPending(track: QueuedTrack): Promise<SpotifyTrackMeta> {
    if (track.match === undefined && track.uri !== null) {
      try {
        const { tracks } = await resolveSpotifyUrl(track.uri, track.requestedById, this.#spotify);
        if (tracks[0] !== undefined) return tracks[0];
      } catch (error) {
        logger.debug({ err: error, title: track.title }, 'Using the saved details of a song');
      }
    }
    return {
      title: track.title,
      artist: track.author,
      durationMs: track.durationMs,
      artworkUrl: track.artworkUrl,
      isrc: track.match?.isrc ?? null,
      album: track.match?.album ?? null,
      spotifyId: null,
      spotifyUrl: track.uri,
    };
  }

  /**
   * Smart autoplay: pick tracks that continue the guild's listening session.
   *
   * Seeded from YouTube's own mix for the track just played, because that is
   * the only source here that understands taste. Searching an artist's name —
   * what this used to do — returns whatever YouTube ranks globally for that
   * string, so a Hindi set could wander into unrelated English pop by the
   * second or third pick. A mix for a Hindi track stays Hindi.
   *
   * Falls back to the artist search when no mix is available, then filters both
   * for freshness — nothing already in the recent history, no live streams,
   * sane durations, and at most two picks per artist so the radio does not
   * collapse into one act's discography.
   */
  async pickAutoplayTracks(
    guildId: string,
    count: number = AUTOPLAY_PICK_TARGET,
  ): Promise<readonly QueuedTrack[]> {
    const node = this.shoukaku.getIdealNode();
    if (node === undefined) return [];
    const wanted = Math.max(1, Math.min(count, AUTOPLAY_MAX_PICKS));

    const history = await this.#store.recentHistory(
      guildId,
      40,
      this.#players.get(guildId)?.voiceChannelId,
    );
    // The very first song of a fresh guild is still playing when the low-
    // water refill first asks, and its history row is only written when it
    // ends. What is playing IS the session; it seeds until history exists —
    // and so does a restored queue whose history was pruned or unreadable:
    // the tracks it holds are what the room was listening to.
    const player = this.#players.get(guildId);
    const current = player?.queue.current ?? null;
    const queued: AnchorHistoryEntry[] =
      history.length > 0 || player === undefined
        ? []
        : [...player.queue.tracks]
            .reverse()
            .slice(0, 10)
            .map((track) => ({
              title: track.title,
              author: track.author,
              identifier: track.identifier,
              origin: trackOrigin(track),
              skipped: false,
            }));
    if (history.length === 0 && current === null && queued.length === 0) return [];

    // Anchor-based seeds: user-originated plays anchor the generation, the
    // newest autoplay play joins only as discounted context. Seeding from
    // the raw last-4 plays here — origin-blind — was the primary source of
    // taste drift.
    const seeds = selectAutoplaySeeds([
      ...(current === null
        ? []
        : [
            {
              title: current.title,
              author: current.author,
              identifier: current.identifier,
              origin: trackOrigin(current),
              skipped: false,
            },
          ]),
      ...history,
      ...queued,
    ]);

    // The recommendation engine goes first when it is configured: it knows the
    // guild's taste, its recent skips and the language it listens in, none of
    // which a mix URL does. It returns nothing when Last.fm is unavailable or
    // the pool came back thin, and the YouTube-mix path below then runs exactly
    // as it did before any of this existed.
    const engine = this.#autoplay;
    if (engine !== undefined) {
      // The session's queued-set must be current BEFORE generation reads it:
      // this is the hard "already in the queue" exclusion.
      this.#syncSessionQueue(guildId);
      const room = this.#roomOf(guildId);
      const recommended = room === undefined ? [] : await engine.take(room, wanted, seeds);
      if (recommended.length > 0) {
        logger.info(
          {
            event: 'RECOMMENDATION_QUEUED',
            guildId,
            roomId: room?.roomId,
            strategy: 'recommender',
            picked: recommended.length,
          },
          'Autoplay selection',
        );
        return recommended;
      }
      logger.debug({ guildId }, 'Recommender returned nothing; falling back to mixes');
    }

    // The mix fallback shares the recommender's exclusion state where it can:
    // history identifiers always, plus the session's queued/recent sets when
    // the AI stack is wired.
    const fallbackRoom = this.#roomOf(guildId);
    const sessionSnapshot =
      fallbackRoom === undefined
        ? undefined
        : await this.#autoplaySession?.snapshot(fallbackRoom.roomId).catch(() => undefined);
    const playedIdentifiers = new Set([
      ...history.map((entry) => entry.identifier),
      ...(sessionSnapshot?.recentIdentifiers ?? []),
      ...(sessionSnapshot?.queuedIdentifiers ?? []),
    ]);
    const excludedKeys = new Set([
      ...(sessionSnapshot?.recentKeys ?? []),
      ...(sessionSnapshot?.queuedKeys ?? []),
      ...(sessionSnapshot?.reservedKeys ?? []),
    ]);
    // "Artist - Topic" / "ArtistVEVO" are YouTube channel artifacts, not names.
    const cleanAuthor = (author: string): string =>
      author.replace(/\s*-\s*Topic$/iu, '').replace(/VEVO$/iu, '');

    // Last-resort artist search seeds from the artists the USER played.
    const authorPool = history.filter((entry) => entry.origin === 'user' && !entry.skipped);
    const seedAuthors = [
      ...new Set(
        (authorPool.length > 0 ? authorPool : history)
          .slice(0, 8)
          .map((entry) => cleanAuthor(entry.author)),
      ),
    ]
      .filter((author) => author.length > 0)
      .slice(0, 3);

    const picks: QueuedTrack[] = [];
    const perAuthorCount = new Map<string, number>();
    const requester = { id: this.#client.user?.id ?? '0', name: 'Autoplay' };

    // With the AI stack attached, mix and search results are no longer taken
    // as they come: they are gathered, filtered through the planner's seed
    // language + style constraint, and only then capped per artist. Without it
    // (no planner or no room) the behaviour is exactly what it always was.
    const planner = this.#planner;
    const constrained = planner !== undefined && fallbackRoom !== undefined;
    const gathered: QueuedTrack[] = [];
    /** Bounds the tag lookups the constraint costs. */
    const GATHER_MAX = 25;
    const gatherFull = (): boolean =>
      constrained ? gathered.length >= GATHER_MAX : picks.length >= wanted;

    /** Take a track unless its artist already has two picks. */
    const accept = (track: QueuedTrack): void => {
      if (picks.length >= wanted) return;
      const author = cleanAuthor(track.author);
      if ((perAuthorCount.get(author) ?? 0) >= 2) return;
      perAuthorCount.set(author, (perAuthorCount.get(author) ?? 0) + 1);
      picks.push(track);
    };

    /** Constrain what was gathered, then take it in order. Returns before/after counts. */
    const flush = async (): Promise<{ before: number; after: number }> => {
      const before = gathered.length;
      if (!constrained) return { before, after: before };
      // The constraint reads the artist's tags, so it gets the cleaned name
      // ("Seedhe Maut - Topic" would look up a channel, not an artist).
      const kept = await planner.constrainRefill(
        fallbackRoom,
        seeds,
        gathered.map((track) => ({ title: track.title, author: cleanAuthor(track.author), track })),
        // Relax the seed constraint on any shortfall, as the planner does with
        // its `count`: strict keeping one track of the three still needed must
        // not stop the fill short. The remaining count is used as is, not
        // padded for the two-per-artist cap in `accept`: a padded figure would
        // relax (admit unlinked artists) even when strict already supplies
        // enough distinct picks, and the cap rarely bites across a mix.
        Math.max(1, wanted - picks.length),
      );
      gathered.length = 0;
      for (const entry of kept) accept(entry.track);
      return { before, after: kept.length };
    };

    /** Keep a candidate only if it is fresh, playable and not over-represented. */
    const consider = (raw: LavalinkTrack): void => {
      if (gatherFull()) return;
      const track: QueuedTrack = { ...fromLavalinkTrack(raw, requester), origin: 'autoplay' };

      const trackKey = identityOf(track.author, track.title).key;
      if (playedIdentifiers.has(track.identifier)) return;
      if (excludedKeys.has(trackKey)) return;
      // Within this batch, dedupe by canonical key as well as identifier —
      // two different uploads of one song are still one song.
      if (
        [...picks, ...gathered].some(
          (pick) =>
            pick.identifier === track.identifier ||
            identityOf(pick.author, pick.title).key === trackKey,
        )
      ) {
        return;
      }
      if (track.isStream) return;
      if (track.durationMs < 60_000 || track.durationMs > 600_000) return;
      if (constrained) gathered.push(track);
      else accept(track);
    };

    // YouTube mixes are keyed by video id, so only plays whose identifier IS one
    // can seed them. That is a question about the *playback* provider, not the
    // catalogue: since SoundCloud became primary, a row displayed as Spotify
    // usually carries a SoundCloud id, and seeding a radio URL with it produces
    // a dead link. `playbackSource` answers it directly; rows predating that
    // column fall back to `source`, which was correct while YouTube was the
    // only provider — exactly the rows this is reading.
    const mixable = history.filter(
      (entry) =>
        playbackSourceOf({
          source: entry.source,
          ...(entry.playbackSource === null ? {} : { playbackSource: entry.playbackSource }),
        }) === 'youtube',
    );
    const userMixable = mixable.filter((entry) => entry.origin === 'user' && !entry.skipped);
    const mixSeeds = (userMixable.length > 0 ? userMixable : mixable).slice(0, 2);

    for (const seed of mixSeeds) {
      if (gatherFull()) break;
      try {
        const mix = await this.#loadIdentifier(
          node,
          `https://www.youtube.com/watch?v=${seed.identifier}&list=RD${seed.identifier}`,
        );
        if (mix?.loadType !== LoadType.PLAYLIST) continue;
        // The mix opens with the seed itself; it is already in the history.
        for (const raw of mix.data.tracks) consider(raw);
      } catch (error) {
        logger.debug({ err: error, seed: seed.identifier }, 'Autoplay mix lookup failed');
      }
    }

    const mixCounts = await flush();
    if (picks.length > 0) {
      logger.info(
        {
          guildId,
          strategy: 'mix',
          seeds: mixSeeds.map((s) => s.identifier),
          picked: picks.length,
          constrained,
          gathered: mixCounts.before,
          kept: mixCounts.after,
        },
        'Autoplay selection',
      );
      return picks;
    }

    for (const seed of seedAuthors) {
      if (gatherFull()) break;

      let response: LavalinkResponse | undefined;
      try {
        response = await this.#loadIdentifier(node, `ytsearch:${seed}`);
      } catch (error) {
        logger.debug({ err: error, seed }, 'Autoplay seed search failed');
        continue;
      }
      if (response?.loadType !== LoadType.SEARCH) continue;

      for (const raw of response.data) consider(raw);
    }

    const searchCounts = await flush();
    logger.info(
      {
        guildId,
        strategy: 'artist-search',
        seeds: seedAuthors,
        picked: picks.length,
        constrained,
        gathered: searchCounts.before,
        kept: searchCounts.after,
      },
      'Autoplay selection',
    );
    return picks;
  }

  /**
   * Rejoin voice and restore queues for guilds configured for 24/7 mode.
   * Called once after the gateway is ready; every failure is per-guild and
   * non-fatal — a missing channel simply skips that guild.
   */
  async restoreStayConnectedPlayers(): Promise<void> {
    let sessions: readonly StayConnectedSession[];
    try {
      // One room per guild: the channel each was most recently playing in.
      // Its other channels keep their queues for whenever somebody starts the
      // bot in them again.
      sessions = await this.#store.stayConnectedSessions();
    } catch (error) {
      logger.warn({ err: error }, '24/7 restore query failed');
      return;
    }

    for (const { guildId, voiceChannelId } of sessions) {
      try {
        // Every skip below is silent by design — none of them is a fault — but
        // silence is also how "24/7 did not come back" becomes unanswerable
        // without a database query, so each says which gate it fell at.
        const persisted = await this.#store.loadPersisted(guildId, voiceChannelId);
        if (persisted === null) {
          logger.debug({ guildId, voiceChannelId }, '24/7 skipped: no queue left to restore');
          continue;
        }

        const guild = this.#client.guilds.cache.get(guildId);
        if (guild === undefined) {
          logger.debug({ guildId }, '24/7 skipped: guild not in cache');
          continue;
        }
        const channel = guild.channels.cache.get(persisted.voiceChannelId);
        if (channel?.isVoiceBased() !== true) {
          logger.debug(
            { guildId, channelId: persisted.voiceChannelId },
            '24/7 skipped: the saved channel is gone or is not a voice channel',
          );
          continue;
        }

        // A room one bot is about to resume playing (or already has) is that
        // bot's; 24/7 only rejoins rooms nobody else is picking up.
        const verdict = decideStayConnectedRestore({
          hasPlayer: this.#players.has(guildId),
          heldBy: await this.#resume?.store.heldElsewhere(
            guildId,
            persisted.voiceChannelId,
            Date.now(),
          ),
          humanListeners: this.#listenerCountIn(persisted.voiceChannelId),
        });
        if (verdict !== 'restore') {
          logger.info(
            { guildId, voiceChannelId, reason: verdict },
            '24/7 skipped: handled elsewhere',
          );
          continue;
        }
        // The same claim the playing restore takes, so the router sends a
        // /play for this room to this bot while it joins.
        //
        // It respects the room's owner key. Another bot restoring this room
        // playing writes that key on PLAYER_CONNECT, and its resume record is
        // briefly removed at that moment (the connect event syncs it as
        // not-yet-playing) until TRACK_START saves it again, so
        // `heldElsewhere` alone can miss it; without this the primary could
        // join a channel another bot is already playing in.
        // Trade-off: after a crash (not a graceful stop) a stale owner key
        // naming another bot (6h TTL) makes the primary skip that 24/7 room
        // until someone /plays there.
        if (
          this.#resume !== undefined &&
          !(await this.#resume.store.claim(guildId, persisted.voiceChannelId, {
            respectOwner: true,
          }))
        ) {
          logger.info({ guildId, voiceChannelId }, '24/7 skipped: room claimed by another bot');
          continue;
        }
        try {
          // Who this radio is for comes back with the queue: the persisted
          // owner, or failing that the most recent person who requested one of
          // the restored tracks.
          const listener =
            persisted.listenerId ??
            [...persisted.tracks]
              .reverse()
              .find((track) => trackOrigin(track) === 'user' && track.requestedById !== '0')
              ?.requestedById ??
            null;
          const player = await this.getOrCreatePlayer({
            guildId,
            voiceChannelId: persisted.voiceChannelId,
            textChannelId: persisted.textChannelId,
            shardId: guild.shardId,
            listenerId: listener,
            // This path restores the queue itself, with its own cursor handling
            // (see the skip below); letting the join do it as well would apply
            // two different resume policies to one queue.
            resumeSavedQueue: false,
          });
          player.queue.restore(persisted.tracks, persisted.currentIndex, persisted.loopMode);
          await player.setVolume(persisted.volume);
          if (listener !== null) {
            void this.#autoplaySession
              ?.setListener(roomIdOf(guildId, persisted.voiceChannelId), listener)
              .catch(() => undefined);
          }

          // Resume from the track after the last known one — the position within
          // the old track is stale by now, and skipping forward beats replaying.
          // The session mirror is synced AFTER the cursor moves, so its queued
          // set reflects what is actually still ahead. A queue that had already
          // reached its end does not stay silent: with autoplay on, the restored
          // listener's taste continues it.
          player.queue.skip();
          this.#syncSessionQueue(guildId);

          /**
           * Restored, and waiting to be asked for.
           *
           * 24/7 means the bot waits in the channel — it does not mean it
           * performs to whoever is standing there. This used to check whether
           * anybody was present and, if so, start playing immediately: restart a
           * container while somebody happened to be in the channel and the bot
           * would appear and begin a queue from a previous session at them, with
           * autoplay inventing more once it ran out. Nobody had asked for any of
           * it.
           *
           * So the queue is loaded and armed either way, and the first `/play`,
           * `/join` or press of the controller starts it.
           */
          player.armRestoredQueue();
          logger.info(
            {
              guildId,
              tracks: persisted.tracks.length,
              listener,
              listenersPresent: player.hasListeners,
            },
            '24/7: rejoined and restored the queue; waiting to be asked',
          );
        } finally {
          await this.#resume?.store.release(guildId, persisted.voiceChannelId);
        }
      } catch (error) {
        logger.warn({ err: error, guildId }, '24/7 restore failed for this guild');
      }
    }
  }

  #emitEvent(
    guildId: string,
    voiceChannelId: string,
    type: PlayerEventType,
    state: PlayerSnapshot | null,
  ): void {
    // Encoded once and used twice: the live broadcast and the retained copy
    // must be byte-identical, and a second `Date.now()` would make them differ.
    const payload = encodePlayerEvent({
      type,
      guildId,
      // On the envelope as well as in the state, so a subscriber can route
      // without parsing — and so a disconnect, whose state is null, still says
      // which room went quiet.
      voiceChannelId,
      sentAt: Date.now(),
      state,
    });
    this.#publishEvent?.(payload);
    // A null state means the player is gone, so the retained snapshot must go
    // with it rather than leave the dashboard greeting new tabs with a ghost.
    this.#retainEvent?.(guildId, voiceChannelId, state === null ? null : payload);
    this.#controllers.get(guildId)?.onEvent(type, state);
    // The player is already out of `#players` when PLAYER_DISCONNECT fires, so
    // a room going away never lands here and never rewrites its record.
    const view = this.#roomView(guildId);
    if (view !== undefined) void this.#resume?.tracker.sync(view);
  }

  /**
   * Whether this guild may rebuild its voice connection right now.
   *
   * One reconnect at a time, and a bounded number inside a rolling window —
   * a voice server that closes the socket as fast as it opens would otherwise
   * keep the bot rejoining forever.
   */
  #claimVoiceReconnect(guildId: string): ReconnectClaim['decision'] {
    const now = Date.now();

    // Budgets outlive their window and were never cleaned up, so a long-lived
    // process kept one per guild that had ever dropped a socket. Sweeping on
    // the claim keeps the map the size of the guilds actually reconnecting.
    for (const stale of expiredReconnects(this.#voiceReconnects, now, VOICE_RECONNECT_WINDOW_MS)) {
      this.#voiceReconnects.delete(stale);
    }

    const claim = claimReconnect(this.#voiceReconnects.get(guildId), now, {
      maxAttempts: VOICE_RECONNECT_MAX_ATTEMPTS,
      windowMs: VOICE_RECONNECT_WINDOW_MS,
      stabilityMs: VOICE_RECONNECT_STABILITY_MS,
    });
    if (claim.decision === 'claimed') this.#voiceReconnects.set(guildId, claim.next);
    return claim.decision;
  }

  /** Remember which Lavalink session this room's player was just bound to. */
  #noteRoomSession(guildId: string): void {
    const sessionId = this.shoukaku.nodes.get(this.#node.name)?.sessionId;
    if (sessionId === undefined || sessionId === null) return;
    this.#roomSessions.set(guildId, { sessionId, at: Date.now() });
  }

  /**
   * Move every room onto the node's current session, a few at a time.
   *
   * Queued behind any sweep already running, and each room is skipped when it
   * is already on the current session, so a duplicate ready does no work.
   */
  #queueSessionSweep(): void {
    this.#sessionSweep = this.#sessionSweep
      .then(async () => {
        const guildIds = [...this.#players.keys()];
        for (let at = 0; at < guildIds.length; at += SESSION_REBUILD_CONCURRENCY) {
          await Promise.all(
            guildIds
              .slice(at, at + SESSION_REBUILD_CONCURRENCY)
              .map((guildId) => this.#rebuildSession(guildId, 'ready', true)),
          );
        }
      })
      .catch((error: unknown) => {
        logger.error({ err: error }, 'Moving rooms onto the new Lavalink session failed');
      });
  }

  /**
   * Bind a room's player to the node's CURRENT Lavalink session.
   *
   * Lavalink forgot the room when it restarted, and Shoukaku never replays it:
   * the player keeps the old session (or a replaced node object whose session
   * is null), so every request answers "Session not found". The room's own
   * `GuildPlayer` survives — only its Shoukaku player is replaced, via a fresh
   * voice join — so queue, history and settings are untouched. Not
   * `#reconnectVoice`: that destroys the room and rebuilds it as a NEW play
   * (new announcement, new history row), which is wrong for a session swap.
   *
   * Concurrent callers share one rebuild. Resolves false when nothing was
   * rebuilt or the rebuild failed; the caller then fails as it always did.
   */
  #rebuildSession(guildId: string, source: 'ready' | 'error', replay: boolean): Promise<boolean> {
    const running = this.#sessionRebuilds.get(guildId);
    if (running !== undefined) return running;
    const run = this.#runSessionRebuild(guildId, source, replay).finally(() => {
      this.#sessionRebuilds.delete(guildId);
    });
    this.#sessionRebuilds.set(guildId, run);
    return run;
  }

  async #runSessionRebuild(
    guildId: string,
    source: 'ready' | 'error',
    replay: boolean,
  ): Promise<boolean> {
    if (this.#shuttingDown) return false;
    const player = this.#players.get(guildId);
    const node = this.shoukaku.nodes.get(this.#node.name);
    const sessionId = node?.sessionId;
    if (
      player === undefined ||
      node === undefined ||
      sessionId === null ||
      sessionId === undefined
    ) {
      return false;
    }
    if (node.state !== Constants.State.CONNECTED) return false;

    const bound = this.#roomSessions.get(guildId);
    if (bound?.sessionId === sessionId) {
      // A ready that finds the room already moved has nothing to do. An error
      // on a session the room was just moved onto means the rebuild did not
      // help; a second one would not either.
      if (source === 'ready') return true;
      if (Date.now() - bound.at < SESSION_REBUILD_COOLDOWN_MS) return false;
    }

    logger.warn(
      { guildId, source, sessionId, previous: bound?.sessionId },
      'Lavalink session changed under a room; rejoining on the new session',
    );
    this.#rebuildingSessions.add(guildId);
    try {
      // Discord's voice connection is fine; only Lavalink lost its player. So
      // first try to keep the connection and just create the player on the new
      // session. Leaving voice would make Discord send the bot a
      // "channel null" voice state, which the voice-state handler reads as a
      // kick and answers by destroying the room.
      const fresh =
        (await this.#reattachPlayer(guildId, node)) ?? (await this.#rejoinVoice(guildId, player));
      // Stamped before the replay: an error the replay hits must find the
      // cooldown already running.
      this.#noteRoomSession(guildId);
      if (this.#players.get(guildId) !== player) {
        // The room was torn down while the rebuild was in flight. Its
        // teardown left voice BEFORE this rebuild registered the fresh player
        // (or joined), so that player would be orphaned and keep voice. Leave
        // again, unless a new room for the guild has since taken over.
        if (!this.#players.has(guildId)) {
          await this.shoukaku.leaveVoiceChannel(guildId).catch(() => undefined);
        }
        return false;
      }
      await player.rebind(fresh, { replay });
      logger.info(
        { guildId, source, replayed: replay },
        'Room moved onto the new Lavalink session',
      );
      return true;
    } catch (error) {
      logger.error(
        { err: error, guildId, source },
        'Could not rebuild the room on the new session',
      );
      // Not stamped: a failed join leaves the room unbound, so the next ready
      // or error may try again.
      return false;
    } finally {
      this.#rebuildingSessions.delete(guildId);
    }
  }

  /**
   * Whether a room is being moved onto a new Lavalink session. The voice-state
   * handler consults it: while the fallback leaves and rejoins voice, the
   * bot's own "left the channel" event is part of the rebuild, not a kick.
   */
  isRebuildingSession(guildId: string): boolean {
    return this.#rebuildingSessions.has(guildId);
  }

  /**
   * Create the room's player on the node's current session without touching
   * Discord: a fresh Shoukaku player is given the existing voice connection's
   * server update, which is how Lavalink learns where to send audio. Mirrors
   * what `Shoukaku.joinVoiceChannel` wires up. Null when there is no usable
   * connection, and the caller falls back to a full rejoin.
   */
  async #reattachPlayer(guildId: string, node: Node): Promise<LavalinkPlayer | null> {
    const connection = this.shoukaku.connections.get(guildId);
    if (connection?.serverUpdate == null || connection.state !== Constants.State.CONNECTED) {
      return null;
    }
    try {
      const fresh = new Player(guildId, node);
      await fresh.sendServerUpdate(connection);
      // The listener `joinVoiceChannel` registered closes over the OLD player;
      // left in place it would keep sending updates to the dead session.
      connection.removeAllListeners('connectionUpdate');
      connection.on('connectionUpdate', (state) => {
        if (state !== Constants.VoiceState.SESSION_READY) return;
        fresh.sendServerUpdate(connection).catch((error: unknown) => {
          logger.warn({ err: error, guildId }, 'Voice server update to Lavalink failed');
        });
      });
      this.shoukaku.players.get(guildId)?.removeAllListeners();
      this.shoukaku.players.set(guildId, fresh);
      return fresh;
    } catch (error) {
      logger.warn({ err: error, guildId }, 'Could not reuse the voice connection; rejoining');
      return null;
    }
  }

  /** Fallback: release the dead connection and join the channel again. */
  async #rejoinVoice(guildId: string, player: GuildPlayer): Promise<LavalinkPlayer> {
    // Releases the old connection and its dead player; the join is then a
    // real transition to Discord, not a no-op on a state it holds.
    await this.shoukaku.leaveVoiceChannel(guildId);
    return this.#joinVoiceChannel(
      guildId,
      player.voiceChannelId,
      this.#client.guilds.cache.get(guildId)?.shardId ?? 0,
    );
  }

  /**
   * Rebuild a voice connection Discord closed under us.
   *
   * Codes like 4006 end the voice session but leave the bot's voice state
   * standing: audio stops, nothing reconnects, and `getPlayer` goes on
   * handing out a player whose connection is dead — so `/play` finds an
   * existing player and returns it rather than rejoining. Nothing short of a
   * restart recovered from that.
   *
   * The queue is rebuilt from memory rather than from the store: it is
   * authoritative while playing, and the persisted copy is a debounced
   * snapshot that can lag. Playback resumes where it stopped, so a reconnect
   * costs a gap rather than the song.
   */
  async #reconnectVoice(guildId: string, code: number, reason: string): Promise<void> {
    // A socket closing because we are shutting down is the teardown itself.
    if (this.#shuttingDown) return;
    const player = this.#players.get(guildId);
    if (player === undefined) return;

    const claim = this.#claimVoiceReconnect(guildId);
    if (claim === 'busy') {
      logger.debug({ guildId, code }, 'Voice close during a rebuild; already handled');
      return;
    }
    if (claim === 'exhausted') {
      logger.error(
        { guildId, code, attempts: VOICE_RECONNECT_MAX_ATTEMPTS },
        'Voice reconnect budget spent; tearing the player down instead of looping',
      );
      await this.destroyPlayer(guildId).catch((error: unknown) => {
        logger.warn({ err: error, guildId }, 'Teardown after a failed reconnect failed');
      });
      return;
    }

    const snapshot = {
      tracks: [...player.queue.tracks],
      currentIndex: player.queue.currentIndex,
      loopMode: player.queue.loopMode,
      volume: player.volume,
      positionMs: player.positionMs,
      voiceChannelId: player.voiceChannelId,
      textChannelId: player.textChannelId,
      listenerId: player.listenerId,
      // Who runs this session. The teardown below clears it, but a reconnect
      // is not the session ending — stripping everyone's DJ because Discord
      // dropped a websocket would be its own bug.
      hostId: this.sessionDj.host(guildId),
      sessionDjIds: this.sessionDj.djIds(guildId),
      // A player that was paused stays paused; only audio that was actually
      // running is worth restarting.
      wasPlaying: player.isPlaying && !player.paused,
    };

    logger.warn(
      { guildId, code, reason, tracks: snapshot.tracks.length, positionMs: snapshot.positionMs },
      'Voice session died; rebuilding the connection',
    );

    let recovered = false;
    try {
      // Teardown first: it is what clears the connection and the voice state
      // that would otherwise make the rejoin a no-op to Discord.
      // The rebuild restarts a playing track at its saved position, so the
      // play continues; recording it here would count it twice.
      await this.destroyPlayer(guildId, { recordPlay: false });
      await delay(VOICE_RECONNECT_DELAY_MS);

      const fresh = await this.getOrCreatePlayer({
        guildId,
        voiceChannelId: snapshot.voiceChannelId,
        textChannelId: snapshot.textChannelId,
        shardId: this.#client.guilds.cache.get(guildId)?.shardId ?? 0,
        listenerId: snapshot.listenerId,
        // The queue comes from the snapshot above, which is fresher than
        // anything the store has.
        resumeSavedQueue: false,
      });

      fresh.queue.restore(snapshot.tracks, snapshot.currentIndex, snapshot.loopMode);
      await fresh.setVolume(snapshot.volume);

      if (snapshot.hostId !== null) this.sessionDj.claimHost(guildId, snapshot.hostId);
      for (const djId of snapshot.sessionDjIds) this.sessionDj.grant(guildId, djId);

      if (snapshot.wasPlaying && fresh.queue.current !== null) {
        await fresh.jumpTo(snapshot.currentIndex);
        if (snapshot.positionMs > 0) await fresh.seekTo(snapshot.positionMs);
      }

      recovered = true;
      logger.info(
        { guildId, code, tracks: snapshot.tracks.length, resumed: snapshot.wasPlaying },
        'Voice session rebuilt',
      );
    } catch (error) {
      logger.error({ err: error, guildId, code }, 'Voice reconnect failed');
    } finally {
      const next = releaseReconnect(
        this.#voiceReconnects.get(guildId),
        recovered ? 'recovered' : 'failed',
        Date.now(),
      );
      if (next === undefined) this.#voiceReconnects.delete(guildId);
      else this.#voiceReconnects.set(guildId, next);
    }
  }

  /**
   * Tear down a guild's player and leave its voice channel.
   *
   * The saved queue survives by default, so every involuntary teardown (a kick,
   * the idle leave, a voice rebuild, shutdown) can be resumed. Pass
   * `discardQueue` only when a person asked to leave: the snapshot is then
   * cleared as `/stop` clears it. The playing track is recorded in history
   * unless `recordPlay: false`, for teardowns whose play continues afterwards.
   */
  async destroyPlayer(
    guildId: string,
    options: { readonly discardQueue?: boolean; readonly recordPlay?: boolean } = {},
  ): Promise<void> {
    const player = this.#players.get(guildId);
    if (player === undefined) return;

    // Free the prefetch buffer with the player; a room that ended should not
    // keep tracks parked in memory waiting for a queue that will never drain.
    // Read from the player, because after the delete below there is nothing
    // left to say which channel this was.
    this.#autoplay?.clear(roomIdOf(guildId, player.voiceChannelId));

    this.#players.delete(guildId);
    this.#roomSessions.delete(guildId);
    // Left on purpose, so no restart should bring the room back. A no-op
    // during shutdown, when the record must survive the teardown.
    void this.#resume?.tracker.forget(guildId, player.voiceChannelId);
    // A resume nobody asked about does not survive the session it belongs to.
    this.#resumeNotices.delete(guildId);
    // Session over: the next person to summon the bot hosts a fresh one.
    // `#reconnectVoice` restores these afterwards, so a voice rebuild does
    // not read as the session ending.
    this.sessionDj.clear(guildId);
    // The queue is gone with the player; the session's queued-mirror must not
    // keep excluding tracks from a queue that no longer exists. Recent-play
    // history intentionally survives: reconnecting must not reset anti-repeat.
    this.#syncSessionQueue(guildId);
    const controller = this.#controllers.get(guildId);
    this.#controllers.delete(guildId);
    if (controller !== undefined) await controller.destroy();
    await player.destroy(options);
    try {
      await this.shoukaku.leaveVoiceChannel(guildId);
    } catch (error) {
      logger.debug({ err: error, guildId }, 'leaveVoiceChannel failed (already gone?)');
    }
    logger.info({ guildId }, 'Player destroyed');
  }

  /** Tear down everything — shutdown path. */
  async destroyAll(): Promise<void> {
    this.#stopNodeSupervisor();
    if (this.#resumeCheckpoint !== undefined) clearInterval(this.#resumeCheckpoint);
    this.#resumeCheckpoint = undefined;
    // Room-resume restarts the same track at its saved position after the
    // restart, so recording it now would count that play twice.
    await Promise.allSettled(
      [...this.#players.keys()].map((id) => this.destroyPlayer(id, { recordPlay: false })),
    );
  }

  /**
   * Resolve user input (URL or free text) into playable tracks.
   *
   * Two questions, asked in that order, and the whole architecture is that
   * order: *what song is this?*, then *which upload most accurately is it?*
   *
   *   1. **Identity.** Spotify first (it alone can answer with an album, an
   *      artist or a playlist), then Deezer, then Apple Music. The winner
   *      becomes a `CanonicalTrack` — title, every credited artist, album,
   *      runtime and, where the catalogue exposes one, an ISRC. The listener
   *      keeps that identity: the catalogue's title, artwork and URL, never
   *      the playback provider's page.
   *   2. **Playback.** The configured provider order (YouTube first by default;
   *      SoundCloud only when enabled), each with
   *      multiple candidates filtered, scored and ranked against the canonical
   *      track. Nothing plays unless it clears that provider's confidence
   *      threshold.
   *
   * A URL bypasses step 1 entirely — the user already said which object they
   * meant — which is what keeps YouTube, SoundCloud, Apple Music and direct
   * HTTP links behaving exactly as before.
   *
   * `source` pins step 2 to one provider when the user chose one; step 1 still
   * runs, because knowing what the song is makes the match better regardless of
   * where it comes from.
   *
   * @throws {NotFoundError} No provider had a match good enough to play. This
   *   is a real outcome, not a bug: a wrong song is worse than an honest miss.
   * @throws {ValidationError} Lavalink rejected the input.
   * @throws {UpstreamError} No node available or the node errored.
   */
  async resolve(
    input: string,
    requestedBy: { readonly id: string; readonly name: string },
    source: PlaybackPreference = 'auto',
  ): Promise<ResolveResult> {
    const node = this.shoukaku.getIdealNode();
    if (node === undefined) {
      throw new UpstreamError('The music server is not available right now. Try again shortly.');
    }

    // `/play source:SoundCloud` with free text while SoundCloud search is off:
    // fail fast with a clear message, before any catalogue lookups.
    const refusal = soundcloudSearchRefusal(
      input,
      source,
      getResolutionSettings().soundcloudEnabled,
    );
    if (refusal !== null) throw new ValidationError(refusal);

    // Spotify links: metadata from the Web API, audio via the playback layer —
    // Spotify audio itself is never streamed.
    if (isSpotifyUrl(input)) {
      return this.#resolveSpotify(input, requestedBy, source);
    }
    if (isSpotifyWebUrl(input)) {
      throw new ValidationError('Unsupported or invalid Spotify link.');
    }

    // A URL names a specific object. There is no identity question to answer —
    // the user already answered it — so it goes straight to Lavalink, which is
    // what keeps YouTube links, SoundCloud links, Apple Music links (through
    // LavaSrc) and plain HTTP audio working exactly as they always have.
    if (/^https?:\/\//iu.test(input.trim())) {
      return this.#resolveDirect(node, input, requestedBy, source);
    }

    // Free text. Identity first, playback second — see `canonical-track.ts`.
    const requestedVariants = requestedVariantsOf(input);

    // A query answered before (by this bot or any other) skips identity and
    // playback entirely. Only unpinned requests take part, in both directions:
    // a `source:` pin is answered from its own provider and must neither read
    // the unpinned answer nor become it. Keyed like the Spotify search cache:
    // case and spacing folded, version words kept ("pasoori acoustic" is not
    // "pasoori").
    const aliasKey = source === 'auto' ? normaliseSpotifySearchQuery(input) : '';
    if (aliasKey !== '') {
      // Memory first and synchronously: only a configured Redis is worth an
      // await in front of the searches below.
      const alias =
        this.#queryAliases.peek(aliasKey) ??
        (this.#queryAliases.hasSharedTier
          ? await this.#queryAliases.lookupShared(aliasKey)
          : undefined);
      const remembered =
        alias === undefined ? null : await this.#resolveFromAlias(alias, requestedBy);
      if (remembered !== null) return { tracks: [remembered], playlistName: null };
    }

    // Start the first playback provider's search for the typed text *now*,
    // while Spotify is still being asked what the text means. For a typed
    // query the two used to run back to back (Spotify ~300-450 ms, then the
    // first YouTube search ~250-320 ms). The resolver may answer straight from
    // this search when its winner is confident and clean audio (Topic upload,
    // lyrics/audio cut), so the wait is then the longer of the two rather than
    // the sum; anything else is ignored and the normal plan runs, because an
    // official music video must not pre-empt the lyrics-first plan. The
    // resolution cache is keyed by canonical identity, which is not known until
    // Spotify answers, so it cannot be consulted first; the resolver checks it
    // before it ever awaits the seed.
    const seed = this.#startSpeculativeSearch(node, input, source);

    // Spotify is the canonical catalogue and the only one of the three that
    // can answer with an album, an artist or a playlist rather than a single
    // track, so it keeps its own path.
    const { match: hit, settled: spotifySettled } = await searchSpotifyBestSettled(input);
    // Every identity stage before the one that wins must have given a real
    // answer, not a failure, before the outcome is aliased for six hours: a
    // Spotify timeout, a provisional refusal or a Deezer/Apple error would
    // otherwise pin the weaker fall-through answer fleet-wide.
    let identitySettled = spotifySettled;
    if (hit !== null) {
      try {
        // A track hit already carries the track, so it is not fetched again.
        const known: SpotifyResolution | undefined =
          hit.track === undefined ? undefined : { tracks: [hit.track], collectionName: null };
        // Only a single track is the recording the typed text names; the seed
        // means nothing for a collection's tracks.
        const answered = await this.#resolveSpotify(
          hit.url,
          requestedBy,
          source,
          known,
          hit.track === undefined ? undefined : seed,
        );
        // A collection resolves to other recordings than the text names and
        // may continue in the background, so only a lone track is aliased.
        // Spotify hits are aliased too: the spotify-search cache holds the same
        // 6 h answer, and both are keyed by the same normalised text, so they
        // age together; the alias just saves the Spotify lookup (and the
        // speculative search above) on top of the resolution.
        const [only] = answered.tracks;
        if (
          hit.track !== undefined &&
          only !== undefined &&
          answered.tracks.length === 1 &&
          answered.background === undefined &&
          identitySettled
        ) {
          this.#rememberAlias(aliasKey, canonicalKey(canonicalFromSpotify(hit.track)), only);
        }
        return answered;
      } catch (error) {
        // The catalogue had a match but nothing playable came of it. The other
        // metadata providers still get their turn below.
        identitySettled = false;
        logger.debug(
          { err: error, query: input, kind: hit.kind, name: hit.name },
          'Spotify-first resolution fell through',
        );
      }
    }

    // Deezer, then Apple Music. Deezer is asked first because it is the only
    // one of the three that exposes an ISRC, and an identification carrying the
    // strongest identifier is worth more than one that does not.
    const { track: identified, settled: identifySettled } = await identifyCanonicalTrackSettled(
      input,
    ).catch((error: unknown) => {
      logger.debug({ err: error, query: input }, 'Metadata identification failed');
      return { track: null, settled: false };
    });
    identitySettled &&= identifySettled;
    if (identified !== null) {
      const track = await this.#resolveIdentified(node, identified, requestedBy, {
        preference: source,
        requestedVariants,
        seed,
      });
      if (track !== null) {
        if (identitySettled) this.#rememberAlias(aliasKey, canonicalKey(identified), track);
        return { tracks: [track], playlistName: null };
      }
      // Same as the Spotify branch: the identity did not lead to playback, so
      // what plays next is a weaker fall-through, not the settled answer.
      identitySettled = false;
      logger.debug(
        { query: input, identifiedAs: describeCanonical(identified) },
        'Identified the track but no provider had a confident match',
      );
    }

    // Nothing identified it. The query itself becomes the canonical identity —
    // weaker evidence, so the threshold drops with it — but the candidates are
    // still filtered, scored and ranked. "Whatever came back first" is not a
    // fallback this architecture has.
    const fromQuery = canonicalTrack({
      title: input.trim(),
      artist: '',
      durationMs: 0,
      provider: 'query',
    });
    const track = await this.#resolveIdentified(node, fromQuery, requestedBy, {
      preference: source,
      requestedVariants,
      // No catalogue, no runtime and no artist: three of the strongest signals
      // are simply absent, so holding this to the full threshold would reject
      // everything. The vetoes and the ranking are unchanged.
      acceptScore: UNIDENTIFIED_ACCEPT_SCORE,
      // The query is the identity here, so the speculative search for it is
      // exactly the evidence this resolution wants.
      seed,
    });
    if (track !== null) {
      if (identitySettled) this.#rememberAlias(aliasKey, canonicalKey(fromQuery), track);
      return { tracks: [track], playlistName: null };
    }

    throw new NotFoundError('No reliable playable version of that track was found.');
  }

  /**
   * Answer a repeated typed query from its alias and the resolution cache.
   *
   * Null on every doubt (no alias, resolution expired or never stored, its
   * provider no longer allowed), and the caller then resolves normally and
   * re-learns the alias. The provider check is the one `resolvePlayback` makes
   * on its own cache hits.
   */
  async #resolveFromAlias(
    alias: QueryAlias,
    requestedBy: { readonly id: string; readonly name: string },
  ): Promise<QueuedTrack | null> {
    const resolved = await this.#resolutionCache.lookup(alias.key);
    if (resolved === undefined) return null;
    if (!providerOrderFor('auto', getResolutionSettings()).includes(resolved.provider)) {
      return null;
    }
    // Same overlay as `#queuedFromResolution`: the catalogue's identity over
    // the upload's own details.
    return {
      ...fromLavalinkTrack(resolved.candidate.track, requestedBy),
      title: alias.title,
      author: alias.author,
      artworkUrl: alias.artworkUrl,
      uri: alias.uri,
      source: alias.source,
      playbackSource: resolved.provider,
    };
  }

  /**
   * Remember which resolution answered an unpinned typed query. Never called
   * for failures or low-confidence results: only a track that came out of
   * `resolvePlayback` (which caches accepted matches only) gets here, and the
   * alias points at that cache entry rather than copying it.
   */
  #rememberAlias(aliasKey: string, key: string, track: QueuedTrack): void {
    if (aliasKey === '') return;
    this.#queryAliases.set(aliasKey, {
      key,
      title: track.title,
      author: track.author,
      artworkUrl: track.artworkUrl,
      uri: track.uri,
      source: track.source,
    });
  }

  /**
   * Begin the first playback provider's search for typed text before the
   * track's identity is known.
   *
   * Only for `source: 'auto'` free text: a pinned `youtube` / `soundcloud`
   * request is left exactly as it was, and callers invoke this only after the
   * SoundCloud refusal and the Spotify-link / URL checks, so those paths never
   * start a search. The query is the trimmed text, which is what the
   * query-as-identity fallback's plan leads with, so the search cache is shared.
   *
   * The returned promise never rejects: a failure here must neither fail the
   * command nor surface as an unhandled rejection, and it simply seeds
   * nothing. A seed never changes which track wins except by answering early
   * with a confident clean-audio result that clears the same acceptance
   * thresholds.
   *
   * @returns The seed to hand to the resolver, or undefined when none applies.
   */
  #startSpeculativeSearch(
    node: Node,
    input: string,
    source: PlaybackPreference,
  ): ResolveSeed | undefined {
    if (source !== 'auto') return undefined;
    const provider = providerOrderFor('auto', getResolutionSettings())[0];
    if (provider === undefined) return undefined;
    const candidates = this.#providerSearch(node)(input.trim(), provider).catch(
      (error: unknown): readonly LavalinkCandidate[] => {
        logger.debug({ err: error, query: input.trim(), provider }, 'Speculative search failed');
        return [];
      },
    );
    return { provider, candidates };
  }

  /**
   * Resolve an identified recording to a single queueable track.
   *
   * @returns null when no playback provider produced a confident match. The
   *   caller decides what that means — another metadata provider, or an honest
   *   failure — but it never means "play the best of a bad set".
   */
  async #resolveIdentified(
    node: Node,
    wanted: CanonicalTrack,
    requestedBy: { readonly id: string; readonly name: string },
    options: {
      readonly preference: PlaybackPreference;
      readonly requestedVariants?: ReadonlySet<string> | undefined;
      readonly acceptScore?: number | undefined;
      readonly seed?: ResolveSeed | undefined;
    },
  ): Promise<QueuedTrack | null> {
    const resolved = await this.#resolvePlayable(node, wanted, options);
    if (resolved === null) return null;

    // Which catalogue's identity the listener sees.
    //
    // Deezer has its own place in the source enum, so a Deezer-identified track
    // displays as Deezer and links to its Deezer page. Apple Music does not —
    // adding one is a database migration — so an Apple-identified track keeps
    // the canonical title, artist and artwork but displays as, and links to,
    // the provider that actually streamed it. A track labelled "youtube"
    // carrying an Apple Music URL would be worse than either. The Apple link is
    // not lost: `platform-links` surfaces it in the now-playing embed.
    const identity: CanonicalTrack =
      wanted.provider === 'query'
        ? // Nothing identified this, so there is no catalogue identity to
          // impose — the upload's own title and artist are the best available
          // description of what is about to play.
          {
            ...wanted,
            title: resolved.candidate.title,
            primaryArtist: resolved.candidate.author,
            artists: [resolved.candidate.author],
            url: null,
            artworkUrl: null,
          }
        : wanted.provider === 'apple-music'
          ? { ...wanted, url: null }
          : wanted;
    const displaySource: MusicSource = wanted.provider === 'deezer' ? 'deezer' : resolved.provider;

    return this.#queuedFromResolution(resolved, identity, requestedBy, displaySource);
  }

  /**
   * A URL, handed to Lavalink unchanged.
   *
   * Untouched by the matcher on purpose: the user named the exact object, and
   * second-guessing an explicit link is not this system's job. This is also the
   * path that keeps direct HTTP audio playable.
   */
  async #resolveDirect(
    node: Node,
    input: string,
    requestedBy: { readonly id: string; readonly name: string },
    source: PlaybackPreference,
  ): Promise<ResolveResult> {
    const { soundcloudEnabled } = getResolutionSettings();
    // Defence in depth: `resolve()` already refuses SoundCloud-pinned text while
    // SoundCloud is off, but nothing here may ever build a scsearch: query then.
    const searchSource: PlaybackProvider =
      source === 'soundcloud' && soundcloudEnabled ? 'soundcloud' : 'youtube';
    // A SoundCloud link is still handed to Lavalink (it may work); if the
    // lookup fails while SoundCloud is off, say why instead of a generic error.
    const linkFailure = explainSoundcloudLinkFailure(input, soundcloudEnabled);

    let response: LavalinkResponse | undefined;
    try {
      response = await this.#loadIdentifier(node, buildSearchQuery(input, searchSource));
    } catch (error) {
      if (linkFailure !== null) throw new ValidationError(linkFailure, { cause: error });
      throw new UpstreamError('Track lookup failed. Try again shortly.', { cause: error });
    }

    if (response === undefined) {
      if (linkFailure !== null) throw new ValidationError(linkFailure);
      throw new NotFoundError('No results for that query.');
    }

    switch (response.loadType) {
      case LoadType.TRACK:
        return { tracks: [fromLavalinkTrack(response.data, requestedBy)], playlistName: null };

      case LoadType.SEARCH: {
        const [first] = response.data;
        if (first === undefined) throw new NotFoundError('No results for that query.');
        return { tracks: [fromLavalinkTrack(first, requestedBy)], playlistName: null };
      }

      case LoadType.PLAYLIST:
        return {
          tracks: response.data.tracks.map((track) => fromLavalinkTrack(track, requestedBy)),
          playlistName: response.data.info.name,
        };

      case LoadType.EMPTY:
        if (linkFailure !== null) throw new ValidationError(linkFailure);
        throw new NotFoundError('No results for that query.');

      case LoadType.ERROR:
        if (linkFailure !== null) throw new ValidationError(linkFailure);
        throw new ValidationError(
          `That could not be loaded: ${response.data.message || 'unknown error'}.`,
        );
    }
  }
}
