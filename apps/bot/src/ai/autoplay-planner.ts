/**
 * The autoplay planner — where "play what I like, occasionally surprise me"
 * is actually decided.
 *
 * The recommender underneath this is a similarity engine: hand it a seed and
 * it returns the neighbourhood. Left to run autoplay on its own, that is what
 * a listener gets — a neighbourhood — and a neighbourhood is not a person's
 * taste. A person's taste is mostly songs they already know: the ones they
 * asked for, saved, put in a playlist, or kept finishing. So this module keeps
 * two pools apart and never lets the scoring of one leak into the other:
 *
 *   KNOWN     — requested / playlist / library / history, scored by how much
 *               THIS listener has demonstrated they like each song
 *   DISCOVERY — the similarity engine's output, minus everything in KNOWN, so
 *               a discovery is by construction something the listener has not
 *               played, saved or listed
 *
 * A slot plan decides the rhythm — a few known songs, then exactly one
 * discovery, then back — and the plan is read off the session itself so the
 * rhythm carries across the two-track batches autoplay generates in. The pick
 * for each slot then comes from that slot's pool and nowhere else.
 *
 * Everything here works on canonical (artist, title, duration) identities. The
 * planner never names a provider: a chosen song is handed to the resolvers the
 * music layer injected, and SoundCloud-versus-YouTube is decided there.
 */
import { getLogger } from '../lib/logger.js';
import type { QueuedTrack } from '../music/track.js';

import {
  judgeCandidate,
  LINKED_ARTIST_MIN_WEIGHT,
  RELAX_LEVELS,
  UNKNOWN_CLASSIFICATION,
  type Classification,
  type ConstraintContext,
  type ConstraintVerdict,
  type RelaxLevel,
  type SeedHistory,
} from './autoplay-constraint.js';
import {
  artistSimilarity,
  neighbourhoodScore,
  similarityBetween,
  type CooccurrenceService,
  type CooccurrenceSignals,
} from './cooccurrence.js';
import {
  explainFamiliar,
  scoreFamiliar,
  type FamiliarCandidate,
  type FamiliarScoringContext,
  type ScoredFamiliar,
} from './familiar-scoring.js';
import type { FamiliarPoolService } from './familiar.js';
import { identityOf } from './identity.js';
import {
  DEFAULT_INTERLEAVE,
  planSlots,
  type AutoplayKind,
  type InterleaveConfig,
} from './interleave.js';
import { languageFromText } from './language.js';
import type { RoomRef } from './room.js';
import type { SpotifyTasteService } from './spotify-taste.js';
import { TrackProfileResolver, type TrackProfile } from './track-profile.js';
import { MusicOrchestrator } from './orchestrator.js';
import type { RecommendationExclusions, RecommendationService, TrackSeed } from './recommender.js';
import type { ScoredCandidate } from './scoring.js';
import type { AutoplaySessionStore, SessionSnapshot } from './session.js';
import {
  blendProfiles,
  type RecentContext,
  type TasteProfile,
  type UserTasteService,
} from './taste.js';

const logger = getLogger('autoplay-planner');

/** One generated pick, with the key its reservation is held under. */
export interface GeneratedTrack {
  readonly track: QueuedTrack;
  readonly reservedKey: string;
}

/**
 * What the autoplay engine needs from whatever chooses its songs.
 *
 * The engine owns buffering, gating and TTLs; it should not care whether the
 * songs come from this planner, the bare recommender, or a test double.
 */
export interface AutoplayGenerator {
  generate(
    room: RoomRef,
    seeds: readonly TrackSeed[],
    count: number,
    options: { readonly background: boolean },
  ): Promise<readonly GeneratedTrack[]>;
}

/**
 * The two ways a chosen song becomes audio. Injected by the music layer,
 * which is the only place allowed to know about playback providers.
 *
 * Two functions rather than one because the inputs genuinely differ: a known
 * song carries a runtime and usually a catalogue URL, which make the match
 * far more certain than a bare artist–title pair ever can be.
 */
export interface PlannerResolvers {
  readonly resolveKnown: (
    room: RoomRef,
    candidate: FamiliarCandidate,
  ) => Promise<QueuedTrack | null>;
  readonly resolveDiscovery: (
    room: RoomRef,
    candidate: { readonly title: string; readonly artist: string },
  ) => Promise<QueuedTrack | null>;
  /**
   * Narrow the session's remembered listeners to the ones actually in the
   * voice channel right now. Only the music layer can answer this — the
   * planner sees a ledger, not a room. Absent, every remembered listener
   * counts, which is the old behaviour.
   *
   * Takes the room rather than the guild because the answer is different for
   * each channel, and asking the wrong one would tune a room to the people
   * next door.
   */
  readonly presentListeners?: (room: RoomRef, listenerIds: readonly string[]) => readonly string[];
}

export interface PlannerConfig {
  /** Hard language isolation; never relaxed by cooldown or pool fallback. */
  readonly languageSpecific: boolean;
  readonly interleave: InterleaveConfig;
  /** Known songs scoring below this are not played merely to fill a slot. */
  readonly familiarMinScore: number;
  /** At or above this a known song counts toward "the pool is strong". */
  readonly familiarStrongScore: number;
  /** Discoveries scoring below this are not introduced at all. */
  readonly discoveryMinScore: number;
  /** How many listeners' personal profiles blend into the room's taste. */
  readonly maxListeners: number;
  /** Extra candidates tried for a slot whose pick failed to resolve. */
  readonly resolveRetries: number;
  /** Known candidates whose artists get tags fetched before the final ranking. */
  readonly familiarTagShortlist: number;
  /**
   * Intelligent repetition: a song played within this window, or within
   * this many recent plays, is excluded from BOTH pools. Beyond it the song
   * is eligible again and the familiar scorer's rest curve decides how
   * eager autoplay should be to bring it back.
   */
  readonly repeatCooldownMs: number;
  readonly repeatCooldownPlays: number;
  /**
   * Lower bound for the relaxed cooldown (`max(floor, repeatCooldownMs / 2)`).
   * A single relaxation step: at the default 3 h cooldown the relaxed window
   * is 90 min and this floor only bites when an operator configures a
   * cooldown of an hour or less.
   */
  readonly relaxedCooldownFloorMs: number;
}

export const DEFAULT_PLANNER_CONFIG: PlannerConfig = {
  languageSpecific: true,
  interleave: DEFAULT_INTERLEAVE,
  familiarMinScore: 0.35,
  familiarStrongScore: 0.6,
  discoveryMinScore: 0.3,
  maxListeners: 3,
  resolveRetries: 2,
  familiarTagShortlist: 40,
  repeatCooldownMs: 3 * 60 * 60_000,
  repeatCooldownPlays: 12,
  relaxedCooldownFloorMs: 30 * 60_000,
};

/** Penalty per disliked song by the same artist, capped at two. A dislike is about a song, not a discography. */
const DISLIKED_ARTIST_PENALTY = 0.1;
const DISLIKED_ARTIST_PENALTY_CAP = 2;

/**
 * Hard ceiling on candidates one slot may touch, independent of the retry
 * budget. A lost reservation does not spend a retry (it is not the
 * candidate's fault), so without this a contended guild could walk the whole
 * pool one Redis round trip at a time while a listener waits.
 */
const MAX_SLOT_ITERATIONS = 12;

/** Guild profile weight relative to a listener's own profile in the blend. */
/**
 * Ceiling on how much a Spotify artist can be worth as an affinity.
 *
 * Deliberately well under 1: saving a song is a weaker statement than playing
 * it here and letting it run, and the profile's own numbers are earned from
 * real completions. High enough to get an unheard-here artist onto the
 * recommender's seed list, low enough that it cannot outrank what the room has
 * actually demonstrated.
 */
const SPOTIFY_ARTIST_WEIGHT = 0.5;

const GUILD_PROFILE_WEIGHT = 0.6;
const LISTENER_PROFILE_WEIGHT = 1;

/**
 * What the planner needs from the dislike store. An interface rather than the
 * service class so the AI layer depends on a shape, not on Prisma.
 */
export interface DislikeSource {
  /**
   * Everything the planner needs in one read: the canonical keys disliked by
   * any of these Discord users, and per artist how many of their songs were.
   */
  dislikesFor(discordIds: readonly string[]): Promise<{
    readonly keys: ReadonlySet<string>;
    readonly artistCounts: ReadonlyMap<string, number>;
  }>;
}

interface PlannerServices {
  readonly session: AutoplaySessionStore;
  readonly taste: UserTasteService;
  readonly familiar: FamiliarPoolService;
  readonly recommender: RecommendationService;
  readonly dislikes?: DislikeSource;
  /** Behavioural similarity — what the room plays, saves and lists together. */
  readonly cooccurrence?: CooccurrenceService;
  /**
   * Metadata enrichment: normalised genres, families and a confidence-aware
   * language for each known candidate on the shortlist. Optional so the
   * planner runs on raw tags when no resolver is wired.
   */
  readonly profiles?: TrackProfileResolver;
  /** The room's linked Spotify libraries, as an artist-level taste prior. */
  readonly spotifyTaste?: SpotifyTasteService;
  readonly config?: Partial<PlannerConfig>;
}

/**
 * How much "the room plays these together" moves a score. Known songs get the
 * larger share: behaviour is the strongest evidence there is about what fits
 * next when no audio features exist. A discovery only gets an artist-level
 * nudge — by definition the room has no behaviour on the song itself.
 */
const BEHAVIOUR_FAMILIAR_WEIGHT = 0.12;
const BEHAVIOUR_DISCOVERY_WEIGHT = 0.05;

const EMPTY_SIGNALS: CooccurrenceSignals = { tracks: new Map(), artists: new Map() };

/** One cooldown regime for a pool-building pass. */
interface Cooldown {
  readonly ms: number;
  readonly plays: number;
  readonly relaxed: boolean;
}

/** Everything a pool-building pass produces. */
interface Pools {
  readonly exclusions: RecommendationExclusions;
  readonly familiarRanked: readonly ScoredFamiliar[];
  readonly familiarStrong: number;
  readonly discoveryRanked: readonly ScoredCandidate[];
  readonly cooldown: Cooldown;
  readonly cooledDown: number;
  /** Known candidates the cooldown alone removed — what relaxing would give back. */
  readonly cooledOut: number;
}

/** A candidate of either kind, normalised for the slot walk. */
interface SlotCandidate {
  readonly kind: AutoplayKind;
  readonly key: string;
  readonly artistKey: string;
  readonly score: number;
  readonly familiar?: FamiliarCandidate;
  readonly discovery?: { readonly title: string; readonly artist: string };
  readonly label: string;
  /** The single strongest signal behind the score, for the selection log. */
  readonly reason: string;
}

export class AutoplayPlanner implements AutoplayGenerator {
  readonly #services: PlannerServices;
  readonly #config: PlannerConfig;
  #resolvers: PlannerResolvers | undefined;

  constructor(services: PlannerServices) {
    this.#services = services;
    this.#config = { ...DEFAULT_PLANNER_CONFIG, ...services.config };
  }

  /** Wired once by the music layer; the planner is inert until then. */
  setResolvers(resolvers: PlannerResolvers): void {
    this.#resolvers = resolvers;
  }

  get config(): PlannerConfig {
    return this.#config;
  }

  async generate(
    room: RoomRef,
    seeds: readonly TrackSeed[],
    count: number,
    options: { readonly background: boolean },
  ): Promise<readonly GeneratedTrack[]> {
    const resolvers = this.#resolvers;
    if (resolvers === undefined) {
      throw new Error('AutoplayPlanner has no resolvers; the music layer has not attached.');
    }
    if (count <= 0) return [];
    const startedAt = Date.now();
    // 'prefetch' = a background buffer fill (the track-start warm-up AND the
    // refill after a take); 'autoplay' = a synchronous generation for a request.
    // Stamping that on every line of the pass keeps a warm-up from reading like
    // autoplay serving tracks (production logs showed "served 2 familiar
    // tracks" in guilds with autoplay off).
    const purpose = options.background ? 'prefetch' : 'autoplay';

    /**
     * `room.roomId` for anything about this channel — the ledger, the
     * reservations, who is standing here. `room.guildId` for the server's own
     * data: playlists, favourites, the long-term taste profile. Mixing the two
     * up is exactly how two channels would start playing each other's music.
     */
    const { roomId, guildId } = room;
    const snapshot = await this.#services.session.snapshot(roomId);
    // Who this radio is for is a question about the room, and the session
    // ledger cannot answer it: it remembers every requester and the persisted
    // owner long after they have left, so a guild sitting in 24/7 mode with an
    // empty channel kept personalising around someone who had gone home — and
    // whose library and dislikes follow them into whatever server they are
    // listening in now. Only people currently in the voice channel count.
    const present =
      resolvers.presentListeners?.(room, snapshot.listenerIds) ?? snapshot.listenerIds;
    const listenerIds = present.slice(0, this.#config.maxListeners);

    // Taste, recency, the known pool and the dislike ledger are independent reads.
    const [profile, recent, pool, dislikes, behaviour] = await Promise.all([
      this.#blendedProfile(guildId, listenerIds, options),
      this.#services.taste.recentContext(guildId),
      this.#services.familiar.pool(guildId, listenerIds),
      this.#dislikes(listenerIds, snapshot),
      this.#services.cooccurrence?.signals(guildId, listenerIds).catch(() => EMPTY_SIGNALS) ??
        Promise.resolve(EMPTY_SIGNALS),
    ]);
    const disliked = dislikes.keys;
    const dislikedArtists = dislikes.artistCounts;

    const seedArtists = seeds.map((seed) => identityOf(seed.artist, seed.title).artistKey);
    const lead = seeds[0];
    // Language isolation follows the LANGUAGE AND STYLE of the lead seed (the
    // latest thing the listener asked for). The seed's own tags are usually
    // empty (romanized titles), so its class leans on the artist's tags and the
    // room's history; whatever stays unknown restricts autoplay to the seed's
    // own and strongly linked artists instead of ending it.
    let constraint: ConstraintContext | null = null;
    if (this.#config.languageSpecific) {
      if (lead === undefined) return [];
      constraint = await this.#constraintFor(lead, pool, behaviour);
    }
    const sessionLanguage = this.#config.languageSpecific
      ? (constraint?.seed.language ?? null)
      : seedLanguageOf(seeds);
    const now = Date.now();
    const scoringContext: FamiliarScoringContext = {
      profile,
      recent,
      artistFatigue: snapshot.artistFatigue,
      seedArtists,
      sessionLanguage,
      now,
    };
    const passInput = {
      seeds,
      count,
      snapshot,
      profile,
      recent,
      pool,
      disliked,
      dislikedArtists,
      behaviour,
      seedKeys: seeds.map((seed) => identityOf(seed.artist, seed.title).key),
      seedArtists,
      scoringContext,
      options,
      now,
    };

    // Normal cooldown first. If it leaves NOTHING to play — a small library
    // deep into a long session — the same pass runs again with the cooldown
    // relaxed, so the radio brings back songs from a few hours ago rather
    // than falling silent. Hard exclusions (playing, queued, reserved,
    // disliked, the seeds) never relax.
    let pools = await this.#buildPools(passInput, {
      ms: this.#config.repeatCooldownMs,
      plays: this.#config.repeatCooldownPlays,
      relaxed: false,
    });
    // Relaxation is judged on the KNOWN pool alone. A renewing discovery
    // neighbourhood must not keep the listener's own library locked behind
    // the cooldown — that is exactly how a 30-song library turns into six
    // discoveries in a row forty minutes into a session. Nothing to relax
    // when there is no library at all (cold start): that is discovery-only
    // by nature, not by cooldown.
    // …and only when the cooldown is what emptied it. A pool whose songs
    // simply score below the floor gains nothing from a second pass and
    // would pay for one on every generation.
    const knownStarved = pools.familiarRanked.length === 0 && pools.cooledOut > 0;
    if (knownStarved || (pools.familiarRanked.length === 0 && pools.discoveryRanked.length === 0)) {
      const relaxed: Cooldown = {
        ms: Math.max(this.#config.relaxedCooldownFloorMs, this.#config.repeatCooldownMs / 2),
        plays: Math.max(3, Math.floor(this.#config.repeatCooldownPlays / 2)),
        relaxed: true,
      };
      logger.info(
        {
          event: 'AUTOPLAY_RELAXED',
          guildId,
          cooldownMs: relaxed.ms,
          cooldownPlays: relaxed.plays,
        },
        'No eligible candidates under the normal cooldown; relaxing repetition rules',
      );
      pools = await this.#buildPools(passInput, relaxed);
    }
    const { exclusions } = pools;
    let { familiarRanked, familiarStrong, discoveryRanked } = pools;
    let constraintRelaxLevel: RelaxLevel = 0;
    if (constraint !== null) {
      // The constraint runs AFTER the cooldown relaxation above, so the
      // cooldown's `relaxed` flag can never see it empty the pools. It gets its
      // own graded relaxation, on the same pre-constraint pools (see
      // `RelaxLevel`): strict first, then unknowns, then known style mismatches.
      const judged = await this.#gradedFilter(
        [
          ...familiarRanked.map((entry) => ({ ...entry.candidate, artistKey: entry.artistKey })),
          ...discoveryRanked.map((entry) => ({ ...entry.candidate, artistKey: entry.artistKey })),
        ],
        constraint,
        count,
      );
      // Strict survivors keep their ranks ahead of anything a relaxed level
      // newly admits; each pool's own ranking holds within both groups.
      const familiarCount = familiarRanked.length;
      const select = <T>(entries: readonly T[], offset: number): readonly T[] => {
        const strict = entries.filter((_entry, index) => judged.strict[offset + index] === true);
        const added = entries.filter(
          (_entry, index) =>
            judged.allowed[offset + index] === true && judged.strict[offset + index] !== true,
        );
        return [...strict, ...added];
      };
      familiarRanked = select(familiarRanked, 0);
      discoveryRanked = select(discoveryRanked, familiarCount);
      familiarStrong = familiarRanked.filter(
        (entry) => entry.score >= this.#config.familiarStrongScore,
      ).length;
      constraintRelaxLevel = judged.level;
      this.#logConstraint(roomId, 'planner', constraint, purpose, {
        kept: familiarRanked.length + discoveryRanked.length,
        strictKept: judged.strictKept,
        relaxLevel: judged.level,
        ...judged.tally,
      });
    }

    logger.info(
      {
        event: 'CANDIDATE_GENERATION',
        purpose,
        guildId,
        familiarPool: pool.length,
        familiarEligible: familiarRanked.length,
        familiarStrong,
        discoveryEligible: discoveryRanked.length,
        disliked: disliked.size,
        cooledDown: pools.cooledDown,
        relaxed: pools.cooldown.relaxed,
        constraintRelaxLevel,
        listeners: listenerIds.length,
      },
      'Candidate pools built',
    );

    /* --- Plan the rhythm ------------------------------------------------- */

    const kinds = planSlots({
      count,
      recentKinds: snapshot.recentAutoplayKinds,
      familiarAvailable: familiarRanked.length,
      discoveryAvailable: discoveryRanked.length,
      familiarStrong,
      config: this.#config.interleave,
    });

    const familiarQueue: SlotCandidate[] = familiarRanked.map((entry) => ({
      kind: 'familiar',
      key: entry.trackKey,
      artistKey: entry.artistKey,
      score: entry.score,
      familiar: entry.candidate,
      label: `${entry.candidate.artist} — ${entry.candidate.title}`,
      reason: primaryReason(entry.breakdown, [
        'source',
        'replay',
        'completion',
        'requested',
        'artistAffinity',
        'context',
        'recencyRest',
        'behaviour',
      ]),
    }));
    const discoveryQueue: SlotCandidate[] = discoveryRanked.map((entry) => ({
      kind: 'discovery',
      key: entry.trackKey,
      artistKey: entry.artistKey,
      score: entry.breakdown.final,
      discovery: { title: entry.candidate.title, artist: entry.candidate.artist },
      label: `${entry.candidate.artist} — ${entry.candidate.title}`,
      reason: primaryReason(entry.breakdown, [
        'similarity',
        'tagAffinity',
        'userAffinity',
        'moodFit',
        'novelty',
        'recentBehaviour',
      ]),
    }));

    /* --- Fill the slots -------------------------------------------------- */

    const cycle = new CycleState(exclusions, purpose);
    const results: GeneratedTrack[] = [];
    let blocked = 0;

    // Slots are filled in order, each one to completion (pick → reserve →
    // resolve → retry on failure) before the next: the plan's rhythm is only
    // meaningful if slot N is settled before slot N+1 chooses.
    try {
      for (const kind of kinds) {
        const primary = kind === 'familiar' ? familiarQueue : discoveryQueue;
        const secondary = kind === 'familiar' ? discoveryQueue : familiarQueue;

        let filled = await this.#fillSlot(
          room,
          primary,
          cycle,
          resolvers,
          constraint,
          constraintRelaxLevel,
        );
        blocked += filled.blocked;
        // The plan asked for a kind the pool could not deliver (every candidate
        // failed to resolve, or lost its reservation). The other pool is a
        // better outcome than a hole — but only one swap, so a dead discovery
        // pool cannot turn the whole batch into discoveries.
        if (filled.entry === null && secondary.length > 0) {
          filled = await this.#fillSlot(
            room,
            secondary,
            cycle,
            resolvers,
            constraint,
            constraintRelaxLevel,
          );
          blocked += filled.blocked;
        }
        if (filled.entry !== null) results.push(filled.entry);
      }
    } catch (error) {
      // Picks already committed hold reservations nobody will ever play.
      // Hand them back before the failure propagates, or each stays locked
      // out for the full reservation TTL.
      await this.#services.session
        .release(
          roomId,
          results.map((entry) => entry.reservedKey),
        )
        .catch(() => undefined);
      throw error;
    }

    if (blocked > 0) {
      void this.#services.session
        .recordOutcome(roomId, 'duplicatesBlocked', blocked)
        .catch(() => undefined);
    }

    logger.info(
      {
        event: 'AUTOPLAY_PLAN',
        purpose,
        guildId,
        requested: count,
        plan: kinds,
        served: results.map((entry) => ({
          kind: entry.track.autoplayKind,
          track: `${entry.track.author} — ${entry.track.title}`,
        })),
        relaxed: pools.cooldown.relaxed,
        blocked,
        durationMs: Date.now() - startedAt,
      },
      'Autoplay plan',
    );
    // The arithmetic behind the top of the known pool, for "why did it play
    // that again?" — trace level, one line per candidate.
    if (logger.isLevelEnabled('trace')) {
      for (const entry of familiarRanked.slice(0, 5)) {
        logger.trace(
          { guildId, track: `${entry.candidate.artist} — ${entry.candidate.title}` },
          explainFamiliar(entry),
        );
      }
    }

    return results;
  }

  /**
   * Re-score a shortlist with artist tags attached.
   *
   * Per artist, capped by the shortlist size, and cache-fronted for a week by
   * the recommender — for a pool whose artists are mostly the listener's
   * favourites, every one of these is already warm. Any failure leaves the
   * candidate scored without tags, exactly as pass one had it.
   */
  async #enrichFamiliar(
    shortlist: readonly ScoredFamiliar[],
    context: FamiliarScoringContext,
  ): Promise<readonly ScoredFamiliar[]> {
    if (shortlist.length === 0) return shortlist;

    // With a profile resolver the shortlist gets the full TrackProfile:
    // raw tags plus normalised genres and families (so "Bollywood" and
    // "Hindi Film Songs" land on one affinity key) and a language with a
    // confidence the scorer respects. Enrichment is fetched ONCE PER ARTIST
    // — forty shortlist entries by six artists cost six lookups, not forty —
    // and each song's own profile is then derived without I/O.
    const profiles = this.#services.profiles;
    if (profiles !== undefined) {
      const byArtist = new Map<string, Promise<TrackProfile | null>>();
      const enrichmentFor = (candidate: FamiliarCandidate): Promise<TrackProfile | null> => {
        const artistKey = identityOf(candidate.artist, candidate.title).artistKey;
        let pending = byArtist.get(artistKey);
        if (pending === undefined) {
          pending = profiles
            .resolve({
              title: candidate.title,
              artist: candidate.artist,
              durationMs: candidate.durationMs,
              provider: candidate.source,
            })
            .catch(() => null);
          byArtist.set(artistKey, pending);
        }
        return pending;
      };
      return Promise.all(
        shortlist.map(async (entry) => {
          const candidate = entry.candidate;
          const enriched = await enrichmentFor(candidate);
          if (enriched === null) return entry;
          // The artist's tags apply to every song; the language is resolved
          // per song, because the title's script is the song's own.
          const own = TrackProfileResolver.fromMetadata({
            title: candidate.title,
            artist: candidate.artist,
            durationMs: candidate.durationMs,
            provider: candidate.source,
            tags: enriched.rawTags,
          });
          const tags = [...new Set([...own.rawTags, ...own.genres, ...own.families])];
          return scoreFamiliar(
            {
              ...candidate,
              ...(tags.length === 0 ? {} : { tags }),
              language: { value: own.language.value, confidence: own.language.confidence },
            },
            context,
          );
        }),
      );
    }

    const artists = [...new Set(shortlist.map((entry) => entry.candidate.artist))];
    const tagsByArtist = new Map<string, readonly string[]>();
    await Promise.all(
      artists.map(async (artist) => {
        const tags = await this.#services.recommender.artistTags(artist).catch(() => []);
        if (tags.length > 0) tagsByArtist.set(artist, tags);
      }),
    );
    return shortlist.map((entry) => {
      const tags = tagsByArtist.get(entry.candidate.artist);
      if (tags === undefined) return entry;
      return scoreFamiliar({ ...entry.candidate, tags }, context);
    });
  }

  /**
   * Filter a refill list (the music layer's YouTube-mix / artist-search
   * fallback) by the same seed constraint the planner applies to its pools.
   *
   * That fallback has no language or style filter of its own, which is how
   * other-language history leaked into a seed's autoplay. Order is preserved.
   * Never throws: on an unexpected error nothing is let through, because the
   * alternative is playing the very mix this exists to stop.
   *
   * `minKeep` is how many tracks the caller still needs: when strict keeps
   * fewer, the constraint relaxes level by level, exactly as for the planner's
   * pools. The default of 1 relaxes only when strict keeps nothing.
   */
  async constrainRefill<T extends { readonly title: string; readonly author: string }>(
    room: RoomRef,
    seeds: readonly TrackSeed[],
    tracks: readonly T[],
    minKeep = 1,
  ): Promise<readonly T[]> {
    if (!this.#config.languageSpecific) return tracks;
    try {
      const lead = seeds[0];
      if (lead === undefined) return [];
      const { roomId, guildId } = room;
      const snapshot = await this.#services.session.snapshot(roomId);
      const present =
        this.#resolvers?.presentListeners?.(room, snapshot.listenerIds) ?? snapshot.listenerIds;
      const listenerIds = present.slice(0, this.#config.maxListeners);
      const [pool, behaviour] = await Promise.all([
        this.#services.familiar.pool(guildId, listenerIds).catch(() => []),
        this.#services.cooccurrence?.signals(guildId, listenerIds).catch(() => EMPTY_SIGNALS) ??
          Promise.resolve(EMPTY_SIGNALS),
      ]);
      const context = await this.#constraintFor(lead, pool, behaviour);
      // Same graded judging as the planner, so the fallback can also fill
      // slots rather than reject every unlinked candidate. Strict survivors
      // stay ahead of newly admitted ones; order is otherwise preserved.
      const judged = await this.#gradedFilter(
        tracks.map((track) => ({
          title: track.title,
          artist: track.author,
          artistKey: identityOf(track.author, track.title).artistKey,
        })),
        context,
        minKeep,
      );
      const kept = [
        ...tracks.filter((_track, index) => judged.strict[index] === true),
        ...tracks.filter(
          (_track, index) => judged.allowed[index] === true && judged.strict[index] !== true,
        ),
      ];
      this.#logConstraint(roomId, 'refill', context, 'autoplay', {
        kept: kept.length,
        strictKept: judged.strictKept,
        relaxLevel: judged.level,
        ...judged.tally,
      });
      return kept;
    } catch (error) {
      logger.warn({ err: error, roomId: room.roomId }, 'Refill constraint failed; dropping refill');
      return [];
    }
  }

  /**
   * Classify the lead seed and work out which artists count as linked to it.
   *
   * History for the seed comes from the known pool (the artist's other songs,
   * and songs the room's behaviour ties to this one) so a romanized seed with
   * no tags can still be placed. Linked artists are the seed's strong
   * co-occurrence neighbours: an unknown candidate from one of them is allowed.
   */
  async #constraintFor(
    lead: TrackSeed,
    pool: readonly FamiliarCandidate[],
    behaviour: CooccurrenceSignals,
  ): Promise<ConstraintContext> {
    const seedIdentity = identityOf(lead.artist, lead.title);
    const sameArtist = pool.filter((entry) => {
      const identity = identityOf(entry.artist, entry.title);
      return identity.artistKey === seedIdentity.artistKey && identity.key !== seedIdentity.key;
    });
    const coplayed = pool
      .map((entry) => ({
        title: entry.title,
        artist: entry.artist,
        weight: similarityBetween(
          behaviour,
          identityOf(entry.artist, entry.title).key,
          seedIdentity.key,
        ),
      }))
      .filter((entry) => entry.weight > 0)
      .sort((a, b) => b.weight - a.weight);
    const history: SeedHistory = { sameArtist, coplayed };

    const seed: Classification =
      (await this.#services.profiles?.autoplaySeedClass(lead, history).catch(() => null)) ??
      UNKNOWN_CLASSIFICATION;

    // Neighbours of the seed's artist: its own row plus every row that lists it.
    const linked = new Set<string>();
    const consider = (artistKey: string): void => {
      if (
        artistKey !== seedIdentity.artistKey &&
        artistSimilarity(behaviour, seedIdentity.artistKey, artistKey) >= LINKED_ARTIST_MIN_WEIGHT
      ) {
        linked.add(artistKey);
      }
    };
    for (const neighbour of behaviour.artists.get(seedIdentity.artistKey)?.keys() ?? []) {
      consider(neighbour);
    }
    for (const [artistKey, row] of behaviour.artists) {
      if (row.has(seedIdentity.artistKey)) consider(artistKey);
    }

    return { seed, seedArtistKeys: new Set([seedIdentity.artistKey]), linkedArtistKeys: linked };
  }

  async #classify(input: { title: string; artist: string }): Promise<Classification> {
    return (
      (await this.#services.profiles?.autoplayClass(input).catch(() => null)) ??
      UNKNOWN_CLASSIFICATION
    );
  }

  /** Classifications for each candidate, with metadata concurrency kept bounded. */
  async #classifyAll(
    candidates: readonly { title: string; artist: string }[],
  ): Promise<readonly Classification[]> {
    // A large library must not produce hundreds of simultaneous Last.fm requests.
    const classes: Classification[] = [];
    for (let offset = 0; offset < candidates.length; offset += 8) {
      classes.push(
        ...(await Promise.all(
          candidates.slice(offset, offset + 8).map((candidate) => this.#classify(candidate)),
        )),
      );
    }
    return classes;
  }

  /**
   * Judge candidates strictly; if that yields fewer than `minKeep`, escalate
   * 0 -> 1 -> 2 (see `RelaxLevel`) and stop at the first level that reaches
   * `minKeep` (else level 2). If level 2 admits nothing, the planner returns
   * nothing and the fallback runs: known language mismatches are out at every
   * level.
   *
   * Each candidate is classified ONCE (Last.fm is rate-limited); every level
   * re-judges the same classifications, which is pure and free.
   *
   * `strict[i]` is whether candidate i passes level 0, `allowed[i]` whether it
   * passes the chosen level, so callers can rank strict picks first.
   */
  async #gradedFilter(
    candidates: readonly { title: string; artist: string; artistKey: string }[],
    context: ConstraintContext,
    minKeep: number,
  ): Promise<{
    readonly level: RelaxLevel;
    readonly strict: readonly boolean[];
    readonly allowed: readonly boolean[];
    readonly strictKept: number;
    readonly tally: { language: number; style: number; unlinked: number };
  }> {
    const classes = await this.#classifyAll(candidates);
    const judgeAt = (level: RelaxLevel): ConstraintVerdict[] =>
      candidates.map((candidate, index) =>
        judgeCandidate(
          classes[index] ?? UNKNOWN_CLASSIFICATION,
          candidate.artistKey,
          context,
          level,
        ),
      );
    const strictVerdicts = judgeAt(0);
    const strict = strictVerdicts.map((verdict) => verdict === 'allow');
    const strictKept = strict.filter(Boolean).length;

    let level: RelaxLevel = 0;
    let verdicts = strictVerdicts;
    // A shortfall at level 0 triggers relaxing. Escalate until a level reaches
    // `minKeep`, ending at level 2 when none does; strict picks stay allowed at
    // every level, so merely having one must not stop the climb early.
    const wanted = Math.max(1, minKeep);
    const countAllowed = (list: readonly ConstraintVerdict[]): number =>
      list.filter((verdict) => verdict === 'allow').length;
    if (strictKept < wanted) {
      const byLevel = new Map<RelaxLevel, ConstraintVerdict[]>([[0, strictVerdicts]]);
      for (const next of RELAX_LEVELS) {
        if (next === 0) continue;
        const judged = judgeAt(next);
        byLevel.set(next, judged);
        level = next;
        verdicts = judged;
        if (countAllowed(judged) >= wanted) break;
      }
      // Report the lowest level that achieved the final kept count, so a top
      // level that adds nothing over the one below it does not mislead the logs.
      // When nothing was admitted anywhere, level 2 stays: it is the level
      // that was exhausted, and its tally is the one worth reading.
      const finalCount = countAllowed(verdicts);
      for (const candidateLevel of finalCount === 0 ? [] : RELAX_LEVELS) {
        const judged = byLevel.get(candidateLevel);
        if (judged !== undefined && countAllowed(judged) === finalCount) {
          level = candidateLevel;
          verdicts = judged;
          break;
        }
      }
    }

    const tally = { language: 0, style: 0, unlinked: 0 };
    for (const verdict of verdicts) if (verdict !== 'allow') tally[verdict] += 1;
    return {
      level,
      strict,
      allowed: verdicts.map((verdict) => verdict === 'allow'),
      strictKept,
      tally,
    };
  }

  /** One compact line per constraint pass; the counts say why a pass came up empty. */
  #logConstraint(
    roomId: string,
    path: 'planner' | 'refill',
    context: ConstraintContext,
    purpose: 'prefetch' | 'autoplay',
    counts: {
      kept: number;
      strictKept: number;
      relaxLevel: RelaxLevel;
      language: number;
      style: number;
      unlinked: number;
    },
  ): void {
    const { language, style, confidence, sources } = context.seed;
    logger.info(
      {
        event: 'AUTOPLAY_CONSTRAINT',
        purpose,
        roomId,
        path,
        seed: { language, style, confidence, sources },
        relaxLevel: counts.relaxLevel,
        kept: counts.kept,
        strictKept: counts.strictKept,
        excludedLanguage: counts.language,
        excludedStyle: counts.style,
        excludedUnlinked: counts.unlinked,
      },
      'Autoplay seed constraint',
    );
  }

  /**
   * Fill one slot from one pool: the best remaining candidate that wins its
   * reservation and resolves to something playable that is not a duplicate.
   *
   * Failures cost the candidate, never the slot: a song that no provider can
   * play is released and the next-best is tried, up to the retry budget.
   */
  async #fillSlot(
    room: RoomRef,
    queue: SlotCandidate[],
    cycle: CycleState,
    resolvers: PlannerResolvers,
    constraint: ConstraintContext | null,
    relaxLevel: RelaxLevel,
  ): Promise<{ readonly entry: GeneratedTrack | null; readonly blocked: number }> {
    // Reservations and the resolvers are the room's; the logs name it too, so
    // two channels in one server can be told apart in a trace.
    const { roomId, guildId } = room;
    let attempts = 0;
    let iterations = 0;
    let blocked = 0;
    while (
      queue.length > 0 &&
      attempts <= this.#config.resolveRetries &&
      iterations < MAX_SLOT_ITERATIONS
    ) {
      iterations += 1;
      const candidate = cycle.takeBest(queue);
      if (candidate === null) break;
      attempts += 1;

      const granted = await this.#services.session.reserve(roomId, [candidate.key]);
      if (!granted.has(candidate.key)) {
        // Another generation pass claimed it first. Not a failure of this
        // candidate, so it does not spend a retry.
        attempts -= 1;
        continue;
      }

      const track = await this.#resolve(room, candidate, resolvers);
      if (track === null) {
        await this.#services.session.release(roomId, [candidate.key]).catch(() => undefined);
        logger.debug(
          { guildId, track: candidate.label, kind: candidate.kind },
          'Autoplay pick failed to resolve',
        );
        continue;
      }

      // The resolved upload speaks its own vocabulary (and may be a different
      // song than the one planned); judge what will actually play.
      if (constraint !== null) {
        const artist = candidate.familiar?.artist ?? candidate.discovery?.artist ?? track.author;
        const verdict = judgeCandidate(
          await this.#classify({ title: track.title, artist }),
          candidate.artistKey,
          constraint,
          // The level that admitted this candidate; judging the resolved
          // recording any stricter would undo the relaxation.
          relaxLevel,
        );
        if (verdict !== 'allow') {
          await this.#services.session.release(roomId, [candidate.key]).catch(() => undefined);
          logger.debug(
            { event: 'AUTOPLAY_CONSTRAINT_REJECTED', roomId, verdict },
            'Resolved recording does not follow the seed language and style',
          );
          continue;
        }
      }
      const resolvedKey = identityOf(track.author, track.title).key;
      if (cycle.isDuplicate(track.identifier, resolvedKey)) {
        blocked += 1;
        await this.#services.session.release(roomId, [candidate.key]).catch(() => undefined);
        logger.debug(
          { event: 'CANDIDATE_EXCLUDED', guildId, roomId, track: candidate.label },
          'Post-resolution duplicate blocked',
        );
        continue;
      }
      cycle.commit(candidate, track.identifier, resolvedKey);
      logger.info(
        {
          event: 'AUTOPLAY_SELECTION',
          purpose: cycle.purpose,
          guildId,
          roomId,
          slot: candidate.kind,
          track: candidate.label,
          score: Number(candidate.score.toFixed(3)),
          reason: candidate.reason,
          attempts,
        },
        'Autoplay slot filled',
      );

      return {
        entry: {
          track: {
            ...track,
            origin: 'autoplay',
            autoplayKind: candidate.kind,
            sourceKey: candidate.key,
          },
          reservedKey: candidate.key,
        },
        blocked,
      };
    }
    return { entry: null, blocked };
  }

  async #resolve(
    room: RoomRef,
    candidate: SlotCandidate,
    resolvers: PlannerResolvers,
  ): Promise<QueuedTrack | null> {
    try {
      if (candidate.familiar !== undefined) {
        return await resolvers.resolveKnown(room, candidate.familiar);
      }
      if (candidate.discovery !== undefined) {
        return await resolvers.resolveDiscovery(room, candidate.discovery);
      }
      return null;
    } catch (error) {
      logger.debug({ err: error, track: candidate.label }, 'Autoplay resolution threw');
      return null;
    }
  }

  /**
   * The room's taste: each present listener's own profile, plus the guild's
   * as a weaker prior. A voice channel is people, not a database row, and the
   * people who put songs on are who autoplay should sound like.
   */
  async #blendedProfile(
    guildId: string,
    listenerIds: readonly string[],
    options: { readonly background: boolean },
  ): Promise<TasteProfile> {
    // Listener profiles are only recomputed in the background: on the
    // synchronous path a listener is waiting in silence, and a day-old
    // personal profile beats a fresh one that arrives after the gap.
    const [guild, ...listeners] = await Promise.all([
      this.#services.taste.profile({ guildId }),
      // Scoped to THIS guild, not to the person everywhere. A listener's
      // profile is meant to answer "what does this room's music sound like
      // with them in it", and their listening in another server answers a
      // different question — one whose answer used to leak in here and pull
      // the radio toward whatever they were playing somewhere else.
      ...listenerIds.map((userId) =>
        this.#services.taste.profile({ guildId, userId }, { allowRefresh: options.background }),
      ),
    ]);
    const blended = blendProfiles([
      { profile: guild, weight: GUILD_PROFILE_WEIGHT },
      ...listeners.map((profile) => ({ profile, weight: LISTENER_PROFILE_WEIGHT })),
    ]);
    return this.#withSpotifyArtists(blended, listenerIds);
  }

  /**
   * Fold the room's Spotify artists into the profile's artist affinities.
   *
   * This is the half of the Spotify feature that reaches *discovery*. The
   * recommender already seeds new music from the profile's top artists
   * (`taste-artists` and `discovery` strategies), so an artist somebody plays
   * constantly on Spotify but has never played here starts pulling in
   * neighbours — exactly the music the bot could not otherwise know to suggest.
   *
   * Applied only where it beats what is already known: a saved song is weaker
   * evidence than one this room has sat through, so Spotify may raise an
   * artist the profile has not seen but never lower one it has. Never throws —
   * an unavailable library leaves the profile exactly as it was.
   */
  async #withSpotifyArtists(
    profile: TasteProfile,
    listenerIds: readonly string[],
  ): Promise<TasteProfile> {
    const service = this.#services.spotifyTaste;
    if (service === undefined || listenerIds.length === 0) return profile;

    const affinity = await service
      .artistAffinity(listenerIds)
      .catch(() => new Map<string, number>());
    if (affinity.size === 0) return profile;

    const artistAffinity: Record<string, number> = { ...profile.artistAffinity };
    for (const [artistKey, weight] of affinity) {
      const scaled = weight * SPOTIFY_ARTIST_WEIGHT;
      if (scaled > (artistAffinity[artistKey] ?? 0)) artistAffinity[artistKey] = scaled;
    }
    return { ...profile, artistAffinity };
  }

  /**
   * Build both pools under one cooldown regime.
   *
   * The exclusion set is two-tiered. HARD: what is playing, queued, reserved
   * by another pass, explicitly disliked, or the seeds themselves — never
   * played, whatever the pool looks like. COOLDOWN: recent plays inside the
   * time window or inside the last N plays — a rule about repetition, not
   * about the song, which is why it is allowed to relax.
   */
  async #buildPools(
    input: {
      readonly seeds: readonly TrackSeed[];
      readonly count: number;
      readonly snapshot: SessionSnapshot;
      readonly profile: TasteProfile;
      readonly recent: RecentContext;
      readonly pool: readonly FamiliarCandidate[];
      readonly disliked: ReadonlySet<string>;
      readonly dislikedArtists: ReadonlyMap<string, number>;
      readonly behaviour: CooccurrenceSignals;
      readonly seedKeys: readonly string[];
      readonly seedArtists: readonly string[];
      readonly scoringContext: FamiliarScoringContext;
      readonly options: { readonly background: boolean };
      readonly now: number;
    },
    cooldown: Cooldown,
  ): Promise<Pools> {
    const { snapshot, seeds } = input;

    const cooledKeys = new Set<string>();
    const cooledIdentifiers = new Set<string>();
    snapshot.recentEntries.forEach((entry, index) => {
      // An entry with no timestamp predates the clock; position alone decides.
      const age = entry.playedAt === undefined ? null : input.now - entry.playedAt;
      const inWindow = index < cooldown.plays || (age !== null && age < cooldown.ms);
      if (!inWindow) return;
      cooledKeys.add(entry.key);
      if (entry.altKey !== undefined) cooledKeys.add(entry.altKey);
      if (entry.identifier !== '') cooledIdentifiers.add(entry.identifier);
    });

    const exclusions: RecommendationExclusions = {
      trackKeys: new Set([
        ...cooledKeys,
        ...snapshot.queuedKeys,
        ...snapshot.reservedKeys,
        ...input.disliked,
        // A seed is what is playing or just played; recommending it back is
        // the most jarring repeat there is.
        ...seeds.map((seed) => identityOf(seed.artist, seed.title).key),
      ]),
      identifiers: new Set([...cooledIdentifiers, ...snapshot.queuedIdentifiers]),
    };

    /* --- KNOWN pool ------------------------------------------------------ */

    // Pass one: no tags, no I/O, over the whole pool.
    const roughlyRanked: ScoredFamiliar[] = [];
    const knownKeys = new Set<string>();
    let cooledOut = 0;
    for (const candidate of input.pool) {
      const scored = this.#withArtistPenalty(
        scoreFamiliar(candidate, input.scoringContext),
        input.dislikedArtists,
      );
      // Every known song is "known" for novelty purposes even when it is not
      // eligible to play right now — a discovery must never be a song the
      // listener merely heard too recently.
      knownKeys.add(scored.trackKey);
      if (cooledKeys.has(scored.trackKey) && !input.disliked.has(scored.trackKey)) {
        cooledOut += 1;
        continue;
      }
      if (exclusions.trackKeys.has(scored.trackKey)) continue;
      if (candidate.identifier !== '' && exclusions.identifiers.has(candidate.identifier)) continue;
      roughlyRanked.push(scored);
    }
    roughlyRanked.sort((a, b) => b.score - a.score);

    // Pass two: the shortlist gets its artists' tags — the same cached
    // vocabulary the discovery pool is scored with — so genre and language
    // fit can tell two known songs apart, not just "is it the seed artist".
    const familiarRanked = (
      await this.#enrichFamiliar(
        roughlyRanked.slice(0, this.#config.familiarTagShortlist),
        input.scoringContext,
      )
    )
      // Entries the enrichment left untouched already carry their penalty
      // from pass one; only rescored ones need it applied again.
      .map((entry) =>
        roughlyRanked.includes(entry)
          ? entry
          : this.#withArtistPenalty(entry, input.dislikedArtists),
      )
      .map((entry) => this.#withBehaviour(entry, input))
      .filter((entry) => entry.score >= this.#config.familiarMinScore)
      .sort((a, b) => b.score - a.score);
    const familiarStrong = familiarRanked.filter(
      (entry) => entry.score >= this.#config.familiarStrongScore,
    ).length;

    /* --- DISCOVERY pool -------------------------------------------------- */

    // Skipped when the plan cannot use a discovery anyway: the similarity
    // sweep is the expensive half of a generation pass.
    const wantsDiscovery = this.#config.interleave.discoveryEnabled && seeds.length > 0;
    const discoveryRanked = wantsDiscovery
      ? (
          await this.#discoveryCandidates(
            seeds,
            input.count,
            input.profile,
            input.recent,
            exclusions,
            knownKeys,
            snapshot,
            input.options,
            this.#config.languageSpecific ? (input.scoringContext.sessionLanguage ?? null) : null,
          )
        ).flatMap((entry) => {
          const penalty = this.#artistPenaltyFor(entry.artistKey, input.dislikedArtists);
          // Behaviour on the artist only: a discovery is, by definition, a
          // song the room has never played.
          const boost =
            BEHAVIOUR_DISCOVERY_WEIGHT *
            neighbourhoodScore(
              input.behaviour,
              entry.trackKey,
              entry.artistKey,
              [],
              input.seedArtists,
            );
          if (penalty === 0 && boost === 0) return [entry];
          const final = Math.min(1, entry.breakdown.final - penalty + boost);
          return final >= this.#config.discoveryMinScore
            ? [{ ...entry, breakdown: { ...entry.breakdown, final } }]
            : [];
        })
      : [];

    return {
      exclusions,
      familiarRanked,
      familiarStrong,
      discoveryRanked,
      cooldown,
      cooledDown: cooledKeys.size,
      cooledOut,
    };
  }

  /** The room's dislikes: the session mirror plus the durable store, one read. */
  async #dislikes(
    listenerIds: readonly string[],
    snapshot: SessionSnapshot,
  ): Promise<{
    readonly keys: ReadonlySet<string>;
    readonly artistCounts: ReadonlyMap<string, number>;
  }> {
    const keys = new Set(snapshot.dislikedKeys);
    const store = this.#services.dislikes;
    if (store === undefined || listenerIds.length === 0) return { keys, artistCounts: new Map() };
    try {
      const stored = await store.dislikesFor(listenerIds);
      for (const key of stored.keys) keys.add(key);
      return { keys, artistCounts: stored.artistCounts };
    } catch (error) {
      logger.warn({ err: error }, 'Dislike store read failed; session mirror only');
      return { keys, artistCounts: new Map() };
    }
  }

  /**
   * A dislike is about one song. Its artist takes a small, capped penalty so
   * the room hears a little less of them — never a ban, because "I hate this
   * track" and "I hate this artist" are different statements.
   */
  #artistPenaltyFor(artistKey: string, dislikedArtists: ReadonlyMap<string, number>): number {
    const count = dislikedArtists.get(artistKey) ?? 0;
    return DISLIKED_ARTIST_PENALTY * Math.min(DISLIKED_ARTIST_PENALTY_CAP, count);
  }

  /**
   * Behavioural fit for a known song: how often the room has played it near
   * the seeds, saved it alongside them, or listed it with them. Recorded in
   * the breakdown so "why this one?" can name behaviour as the reason.
   */
  #withBehaviour(
    entry: ScoredFamiliar,
    input: {
      readonly behaviour: CooccurrenceSignals;
      readonly seedKeys: readonly string[];
      readonly seedArtists: readonly string[];
    },
  ): ScoredFamiliar {
    const fit = neighbourhoodScore(
      input.behaviour,
      entry.trackKey,
      entry.artistKey,
      input.seedKeys,
      input.seedArtists,
    );
    if (fit === 0) return entry;
    const score = Math.min(1, entry.score + BEHAVIOUR_FAMILIAR_WEIGHT * fit);
    return { ...entry, score, breakdown: { ...entry.breakdown, behaviour: fit, final: score } };
  }

  #withArtistPenalty(
    entry: ScoredFamiliar,
    dislikedArtists: ReadonlyMap<string, number>,
  ): ScoredFamiliar {
    const penalty = this.#artistPenaltyFor(entry.artistKey, dislikedArtists);
    if (penalty === 0) return entry;
    const score = Math.max(0, entry.score - penalty);
    return {
      ...entry,
      score,
      breakdown: { ...entry.breakdown, dislikedArtistPenalty: penalty, final: score },
    };
  }

  /**
   * Discovery candidates: the similarity engine's ranking with the listener's
   * entire known catalogue removed. A failure here means no discovery this
   * batch, never no music — the known pool does not depend on it.
   */
  async #discoveryCandidates(
    seeds: readonly TrackSeed[],
    count: number,
    profile: TasteProfile,
    recent: RecentContext,
    exclusions: RecommendationExclusions,
    knownKeys: ReadonlySet<string>,
    snapshot: SessionSnapshot,
    options: { readonly background: boolean },
    sessionLanguage: string | null,
  ): Promise<ScoredCandidate[]> {
    try {
      const result = await this.#services.recommender.rank({
        seeds,
        // A wider shortlist than the batch: each slot may burn through a few
        // candidates that fail to resolve.
        count: Math.max(count, 6),
        profile,
        recent,
        intent: {
          ...MusicOrchestrator.continuationIntent(count),
          ...(sessionLanguage === null ? {} : { language: sessionLanguage }),
        },
        exclusions,
        knownKeys,
        session: { recentArtists: snapshot.recentArtists, artistFatigue: snapshot.artistFatigue },
        allowRerank: options.background,
      });
      return result.ranked.filter(
        (entry) => entry.breakdown.final >= this.#config.discoveryMinScore,
      );
    } catch (error) {
      logger.warn({ err: error }, 'Discovery candidate generation failed; familiar only');
      return [];
    }
  }
}

/** The highest-valued signal among `keys` — the one-word answer to "why this song?". */
function primaryReason(breakdown: object, keys: readonly string[]): string {
  const values = breakdown as Readonly<Record<string, number | undefined>>;
  let best = 'score';
  let bestValue = -Infinity;
  for (const key of keys) {
    const value = values[key];
    if (value !== undefined && value > bestValue) {
      bestValue = value;
      best = key;
    }
  }
  return best;
}

/**
 * The language a seed set implies from its script alone. Free and never
 * wrong; the tag-based inference lives inside the recommender, which has the
 * lookups to pay for it.
 */
function seedLanguageOf(seeds: readonly TrackSeed[]): string | null {
  for (const seed of seeds.slice(0, 3)) {
    const language = languageFromText(`${seed.title} ${seed.artist}`);
    if (language !== null) return language;
  }
  return null;
}

/**
 * What one generation cycle has already committed to, across both pools.
 *
 * Two different candidates can be the same song under two spellings, and two
 * different songs can resolve to the same upload; both are caught here, on top
 * of the session-level exclusions the pools were already filtered by.
 */
class CycleState {
  readonly #keys = new Set<string>();
  readonly #identifiers = new Set<string>();
  readonly #artists = new Map<string, number>();
  readonly #exclusions: RecommendationExclusions;

  /** Carried here so slot-level logs can say whether this pass was a warm-up. */
  readonly purpose: 'prefetch' | 'autoplay';

  constructor(exclusions: RecommendationExclusions, purpose: 'prefetch' | 'autoplay') {
    this.#exclusions = exclusions;
    this.purpose = purpose;
  }

  /**
   * Best remaining candidate, preferring an artist this cycle has not used.
   * One song per artist per batch is the default; the cap relaxes only when
   * every remaining candidate would breach it, because a repeat artist still
   * beats an unfilled slot.
   */
  takeBest(queue: SlotCandidate[]): SlotCandidate | null {
    const eligible = (entry: SlotCandidate): boolean =>
      !this.#keys.has(entry.key) && !this.#exclusions.trackKeys.has(entry.key);

    let index = queue.findIndex((entry) => eligible(entry) && !this.#artists.has(entry.artistKey));
    if (index === -1) index = queue.findIndex(eligible);
    if (index === -1) {
      queue.length = 0;
      return null;
    }
    const [taken] = queue.splice(index, 1);
    return taken ?? null;
  }

  isDuplicate(identifier: string, resolvedKey: string): boolean {
    return (
      this.#identifiers.has(identifier) ||
      this.#keys.has(resolvedKey) ||
      this.#exclusions.identifiers.has(identifier) ||
      this.#exclusions.trackKeys.has(resolvedKey)
    );
  }

  commit(candidate: SlotCandidate, identifier: string, resolvedKey: string): void {
    this.#keys.add(candidate.key);
    this.#keys.add(resolvedKey);
    this.#identifiers.add(identifier);
    this.#artists.set(candidate.artistKey, (this.#artists.get(candidate.artistKey) ?? 0) + 1);
  }
}
