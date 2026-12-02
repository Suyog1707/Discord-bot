/**
 * Redis as a shared L2 beneath the in-memory caches on the /play path.
 *
 * Seven bot containers each keep their own search, resolution and catalogue
 * caches, so a song resolved by one was searched again by the next, and every
 * restart started cold. This tier lets them share answers without touching the
 * hot path: L1 stays a plain Map, and Redis is consulted only after an L1 miss.
 *
 * It is an optimisation and nothing more. Reads are bounded by a short timeout
 * (a slow Redis must never be slower than the Lavalink search it is trying to
 * skip), every failure is a miss, and writes are fire-and-forget.
 */
import { createHash } from 'node:crypto';

import { REDIS_NAMESPACE, redisKey } from '@discord-music/shared';
import type { Redis } from '@discord-music/shared/redis';
import type { Track as LavalinkTrack } from 'shoukaku';
import { z } from 'zod';

import { getLogger } from '../lib/logger.js';

const logger = getLogger('shared-cache');

/**
 * Bump when the shape of any shared value changes, so old containers and new
 * ones never read each other's entries during a rolling deploy.
 *
 * Also bump it on a Lavalink major upgrade: encoded tracks are specific to the
 * Lavalink version that produced them. Every bot shares one node, so they are
 * safe to share with each other the rest of the time.
 */
export const SHARED_CACHE_VERSION = 'v1';

/**
 * `spotify-search-v4`: the Spotify free-text ranking used to let a variant
 * ("Pasoori (Acoustic)") win a plain query (v1 -> v2), and v2 still kept it
 * when no original by the queried artist exists in the market (v2 -> v3, now
 * answered null so YouTube finds the original), and v3 could still hold a
 * variant (or null) that the original lookup now replaces with the real
 * original under a credited or remastered title (v3 -> v4). Those answers are cached for
 * six hours in Redis. Renaming just this kind orphans them. Bumping
 * SHARED_CACHE_VERSION instead would also throw away every Lavalink search and
 * resolution entry, which are expensive to rebuild and not wrong: resolutions
 * are keyed by canonical identity, so the acoustic recording's entry stays
 * correct for the acoustic recording and is simply no longer reached by a
 * plain query. Old containers keep reading the old kind during a rolling
 * deploy, which only delays the fix for them.
 */
/**
 * `query-alias-v1` is derived from the Spotify ranking and the identification
 * rules, so bumping `spotify-search-vN` (a ranking or variant-rule change) must
 * bump `query-alias-vN` in the same commit; otherwise an alias keeps serving
 * the answer the old rules produced.
 */
export type SharedCacheKind =
  'search' | 'resolve' | 'meta' | 'spotify-search-v4' | 'spotify-refusal-v1' | 'query-alias-v1';

/*
 * `spotify-refusal-v1` holds only a marker for "Spotify's page held nothing
 * but an unrequested variant of the queried song". It is its own kind rather
 * than a null stored under `spotify-search-v4`, so that kind keeps exactly one
 * shape and a container that predates this one can never read, misparse or
 * overwrite a marker: it simply never looks at the key.
 *
 * `query-alias-v1` maps a normalised typed query to the canonical key of the
 * resolution that answered it, plus the listener-facing identity, so a repeat
 * skips every catalogue and playback search. The playable track itself stays
 * in the `resolve` kind (one copy). See `MusicManager` for the rules.
 */

/** Past this a key is hashed: Redis keys are binary-safe but huge ones are costly. */
const MAX_PLAIN_KEY_LENGTH = 200;

/** The only place a shared-cache key is built, so the version segment cannot be forgotten. */
export function sharedCacheKey(kind: SharedCacheKind, key: string): string {
  const part = key.length > MAX_PLAIN_KEY_LENGTH ? sha1(key) : key;
  return redisKey(REDIS_NAMESPACE.MUSIC_CACHE, SHARED_CACHE_VERSION, kind, part);
}

function sha1(text: string): string {
  return `sha1-${createHash('sha1').update(text).digest('hex')}`;
}

/** A value read back from L2 with the time it stops being valid. */
export interface SharedHit<T> {
  readonly value: T;
  /** Absolute epoch ms, so L1 inherits the remaining lifetime, not a fresh one. */
  readonly expiresAt: number;
}

/** What `ResolutionCache` needs from a shared tier. */
export interface SharedAdapter<T> {
  read(key: string): Promise<SharedHit<T> | undefined>;
  write(key: string, value: T, ttlMs: number): void;
}

const envelopeSchema = z.object({ expiresAt: z.number(), value: z.unknown() });

const DEFAULT_READ_TIMEOUT_MS = 40;

export class SharedCacheTier {
  readonly #redis: () => Redis | undefined;
  readonly #readTimeoutMs: number;

  /**
   * @param options.redis - A getter, because the client drops its handle when
   *   the boot check fails and a captured reference would go stale.
   */
  constructor(options: {
    readonly redis: () => Redis | undefined;
    readonly readTimeoutMs?: number;
  }) {
    this.#redis = options.redis;
    this.#readTimeoutMs = options.readTimeoutMs ?? DEFAULT_READ_TIMEOUT_MS;
  }

  /** The Redis handle when it can answer right now; `enableOfflineQueue` is off, so not-ready means skip. */
  #ready(): Redis | undefined {
    const redis = this.#redis();
    return redis?.status === 'ready' ? redis : undefined;
  }

  async read<T>(
    key: string,
    parse: (raw: unknown) => T | undefined,
  ): Promise<SharedHit<T> | undefined> {
    const redis = this.#ready();
    if (redis === undefined) return undefined;

    let timer: NodeJS.Timeout | undefined;
    try {
      const get = redis.get(key);
      // The GET may lose the race and reject later; without a handler that is
      // an unhandled rejection.
      get.catch(() => undefined);
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => {
          resolve('timeout');
        }, this.#readTimeoutMs);
      });
      const raw = await Promise.race([get, timeout]);
      if (raw === 'timeout') {
        logger.debug({ key }, 'shared cache read timed out');
        return undefined;
      }
      if (raw === null) return undefined;

      const envelope = envelopeSchema.safeParse(JSON.parse(raw));
      if (!envelope.success || envelope.data.expiresAt <= Date.now()) return undefined;
      const value = parse(envelope.data.value);
      if (value === undefined) return undefined;
      return { value, expiresAt: envelope.data.expiresAt };
    } catch (error) {
      logger.debug({ err: error, key }, 'shared cache read failed');
      return undefined;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  write(key: string, value: unknown, ttlMs: number): void {
    try {
      const redis = this.#ready();
      if (redis === undefined) return;
      const payload = JSON.stringify({ expiresAt: Date.now() + ttlMs, value });
      redis.set(key, payload, 'PX', ttlMs).catch((error: unknown) => {
        logger.debug({ err: error, key }, 'shared cache write failed');
      });
    } catch (error) {
      logger.debug({ err: error, key }, 'shared cache write failed');
    }
  }
}

/** Validates what Lavalink gave us; unknown fields (plugin data) pass through. */
const lavalinkTrackSchema = z.looseObject({
  encoded: z.string(),
  info: z.looseObject({
    identifier: z.string(),
    title: z.string(),
    author: z.string(),
    length: z.number(),
    isStream: z.boolean(),
    uri: z.string().nullish(),
    sourceName: z.string(),
    isrc: z.string().nullish(),
  }),
});

export function parseLavalinkTrack(raw: unknown): LavalinkTrack | undefined {
  const parsed = lavalinkTrackSchema.safeParse(raw);
  return parsed.success ? (parsed.data as unknown as LavalinkTrack) : undefined;
}

export function parseLavalinkTracks(raw: unknown): readonly LavalinkTrack[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: LavalinkTrack[] = [];
  for (const item of raw) {
    const track = parseLavalinkTrack(item);
    if (track === undefined) return undefined;
    out.push(track);
  }
  return out;
}
