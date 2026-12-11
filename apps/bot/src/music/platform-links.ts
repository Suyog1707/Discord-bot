/**
 * "Listen on" links for the track that is playing.
 *
 * Audio always comes from one source — YouTube or SoundCloud, because Spotify
 * and Apple Music are DRM-protected and cannot be streamed by anyone. That is
 * an upstream fact, not a limitation of this bot. What we *can* do is identify
 * the same recording on the other platforms and link it, so a listener who
 * wants the track in their own library can open it where they subscribe.
 *
 * Each platform is looked up independently and a failure is simply an absent
 * link: this decorates an embed, and a slow or broken third party must never
 * hold up (or break) playback.
 */
import { getLogger } from '../lib/logger.js';
import { searchSpotifyTrack } from './spotify-resolver.js';

const logger = getLogger('platform-links');

/** Apple's public catalogue search. No key, no account — just a rate limit. */
const ITUNES_SEARCH = 'https://itunes.apple.com/search';
const LOOKUP_TIMEOUT_MS = 4_000;
/** Links change far more slowly than the queue does. */
const CACHE_TTL_MS = 6 * 60 * 60_000;
const CACHE_MAX_ENTRIES = 500;

export interface PlatformLinks {
  readonly youtube: string | null;
  readonly spotify: string | null;
  readonly appleMusic: string | null;
  readonly soundcloud: string | null;
}

export const NO_PLATFORM_LINKS: PlatformLinks = {
  youtube: null,
  spotify: null,
  appleMusic: null,
  soundcloud: null,
};

export function hasAnyLink(links: PlatformLinks): boolean {
  return Object.values(links).some((value) => value !== null);
}

/**
 * Render as Discord markdown, keeping a stable platform order so the field does
 * not reshuffle between tracks.
 */
export function renderPlatformLinks(links: PlatformLinks): string | null {
  const parts = [
    links.youtube === null ? null : `[YouTube](${links.youtube})`,
    links.spotify === null ? null : `[Spotify](${links.spotify})`,
    links.appleMusic === null ? null : `[Apple Music](${links.appleMusic})`,
    links.soundcloud === null ? null : `[SoundCloud](${links.soundcloud})`,
  ].filter((part): part is string => part !== null);

  return parts.length === 0 ? null : parts.join(' · ');
}

interface CacheEntry {
  readonly links: PlatformLinks;
  readonly expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

/** Drop this process's cached platform links; returns how many. */
export function clearLocalPlatformLinksCache(): number {
  const size = cache.size;
  cache.clear();
  return size;
}

/**
 * The SoundCloud flag is part of the key: the result differs by it, so a result
 * computed with SoundCloud off must never be served once it is on (or the other
 * way round) — in production that needs a restart, but tests flip it freely.
 */
function cacheKey(title: string, artist: string, soundcloudEnabled: boolean): string {
  return `${soundcloudEnabled ? 'sc' : 'nosc'}\u0000${title.toLowerCase()}\u0000${artist.toLowerCase()}`;
}

/** Test seam. */
export function resetPlatformLinksCache(): void {
  cache.clear();
}

/** Fetch JSON with a deadline, returning null instead of throwing. */
async function fetchJson<T>(url: string): Promise<T | null> {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS) });
    if (!response.ok) return null;
    return (await response.json()) as T;
  } catch {
    return null;
  }
}

interface ItunesResponse {
  readonly results?: readonly { readonly trackViewUrl?: string }[];
}

async function appleMusicLink(title: string, artist: string): Promise<string | null> {
  const url = new URL(ITUNES_SEARCH);
  url.searchParams.set('term', `${title} ${artist}`.trim());
  url.searchParams.set('entity', 'song');
  url.searchParams.set('limit', '1');

  const body = await fetchJson<ItunesResponse>(url.toString());
  return body?.results?.[0]?.trackViewUrl ?? null;
}

/**
 * Look up `track` on every platform we can reach.
 *
 * @param searchUri - Resolves a Lavalink search prefix (`ytsearch:`/`scsearch:`)
 *   to the matched track's URI. Injected rather than imported so this module
 *   stays independent of the player and is trivially testable.
 * @param options.soundcloudEnabled - Whether SoundCloud search is allowed
 *   (`SOUNDCLOUD_ENABLED`). While off the bot never sends a `scsearch:` query,
 *   so the SoundCloud link is absent — except when the track itself already is
 *   a SoundCloud URL, which costs no search. Passed in, not read here, so this
 *   module stays pure.
 */
export async function resolvePlatformLinks(
  track: { readonly title: string; readonly author: string; readonly uri: string | null },
  searchUri: (prefixedQuery: string) => Promise<string | null>,
  options: { readonly soundcloudEnabled: boolean },
): Promise<PlatformLinks> {
  const { soundcloudEnabled } = options;
  const title = track.title;
  const artist = track.author;
  const key = cacheKey(title, artist, soundcloudEnabled);

  const cached = cache.get(key);
  if (cached !== undefined) {
    if (cached.expiresAt > Date.now()) return cached.links;
    cache.delete(key);
  }

  const query = `${title} ${artist}`.trim();
  // The URI we already hold is authoritative for its own platform — never spend
  // a search re-discovering the track we are currently playing.
  const known = track.uri ?? '';
  const isYouTube = known.includes('youtube.com') || known.includes('youtu.be');
  const isSoundCloud = known.includes('soundcloud.com');
  const isSpotify = known.includes('open.spotify.com');

  const [youtube, soundcloud, spotify, appleMusic] = await Promise.all([
    isYouTube ? Promise.resolve(known) : searchUri(`ytsearch:${query}`).catch(() => null),
    isSoundCloud
      ? Promise.resolve(known)
      : soundcloudEnabled
        ? searchUri(`scsearch:${query}`).catch(() => null)
        : Promise.resolve(null),
    isSpotify ? Promise.resolve(known) : searchSpotifyTrack(title, artist).catch(() => null),
    appleMusicLink(title, artist).catch(() => null),
  ]);

  const links: PlatformLinks = { youtube, spotify, appleMusic, soundcloud };

  if (cache.size >= CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done !== true) cache.delete(oldest.value);
  }
  cache.set(key, { links, expiresAt: Date.now() + CACHE_TTL_MS });

  logger.debug(
    {
      title,
      found: Object.entries(links)
        .filter(([, value]) => value !== null)
        .map(([name]) => name),
    },
    'Platform links resolved',
  );
  return links;
}
