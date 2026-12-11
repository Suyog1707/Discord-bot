/**
 * Typed query -> the resolution that answered it, shared across the fleet.
 *
 * The resolution cache is keyed by canonical identity, which is only known
 * after Spotify / Deezer / Apple have been asked what the typed text means. So
 * a repeat of "pasoori ali sethi" still paid for those catalogue calls (and a
 * speculative YouTube search) before it reached a cache hit. The alias closes
 * that gap: it remembers which canonical key a normalised query ended at, plus
 * the listener-facing identity that resolution displayed.
 *
 * It deliberately holds no playable track. The track stays in the resolution
 * cache (one copy, one TTL, one parser), so an alias whose resolution entry
 * has expired, or names a provider the caller no longer allows, is simply a
 * miss and the caller resolves normally. Aliases are only ever written for
 * `source: auto` requests and only read for them, so a provider pin can never
 * populate or consume the unpinned answer.
 */
import { MUSIC_SOURCES } from '@discord-music/shared';
import { z } from 'zod';

import { sharedCacheKey, type SharedCacheTier } from './shared-cache.js';

/**
 * Same lifetime as the resolution entry it points at (`ResolutionCache`'s
 * default). Longer would only outlive its target; shorter would waste it.
 */
export const QUERY_ALIAS_TTL_MS = 6 * 60 * 60_000;

const MAX_ENTRIES = 1_000;

/** What the listener saw for the original resolution: what `#queuedFromResolution` produced. */
export interface QueryAlias {
  /** `canonicalKey` of the resolution entry to reuse. */
  readonly key: string;
  readonly title: string;
  readonly author: string;
  readonly artworkUrl: string | null;
  readonly uri: string | null;
  readonly source: (typeof MUSIC_SOURCES)[number];
}

const aliasSchema = z.object({
  key: z.string().min(1),
  title: z.string(),
  author: z.string(),
  artworkUrl: z.string().nullable(),
  uri: z.string().nullable(),
  source: z.enum(MUSIC_SOURCES),
});

/** Anything that is not exactly an alias (old shape, garbage) reads as a miss. */
export function parseQueryAlias(raw: unknown): QueryAlias | undefined {
  const parsed = aliasSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}

export class QueryAliasCache {
  readonly #entries = new Map<string, { readonly alias: QueryAlias; readonly expiresAt: number }>();
  readonly #tier: SharedCacheTier | undefined;

  constructor(tier?: SharedCacheTier) {
    this.#tier = tier;
  }

  /** Drop every in-memory alias (the shared tier keeps its own); returns how many. */
  clear(): number {
    const size = this.#entries.size;
    this.#entries.clear();
    return size;
  }

  /** Whether a Redis tier sits behind memory, i.e. whether a miss here is worth awaiting. */
  get hasSharedTier(): boolean {
    return this.#tier !== undefined;
  }

  /**
   * Memory only, synchronously. The caller reads this first so that a process
   * with no Redis (or a warm one) pays no extra await before it starts the
   * catalogue and playback searches.
   */
  peek(query: string): QueryAlias | undefined {
    const local = this.#entries.get(query);
    if (local === undefined) return undefined;
    if (local.expiresAt > Date.now()) return local.alias;
    this.#entries.delete(query);
    return undefined;
  }

  /** Redis after a memory miss; a hit keeps the lifetime it has left. */
  async lookupShared(query: string): Promise<QueryAlias | undefined> {
    const hit = await this.#tier?.read(sharedCacheKey('query-alias-v1', query), parseQueryAlias);
    if (hit === undefined) return undefined;
    this.#store(query, hit.value, hit.expiresAt);
    return hit.value;
  }

  set(query: string, alias: QueryAlias): void {
    this.#store(query, alias, Date.now() + QUERY_ALIAS_TTL_MS);
    this.#tier?.write(sharedCacheKey('query-alias-v1', query), alias, QUERY_ALIAS_TTL_MS);
  }

  #store(query: string, alias: QueryAlias, expiresAt: number): void {
    this.#entries.delete(query);
    if (this.#entries.size >= MAX_ENTRIES) {
      const oldest = this.#entries.keys().next();
      if (oldest.done !== true) this.#entries.delete(oldest.value);
    }
    this.#entries.set(query, { alias, expiresAt });
  }
}
