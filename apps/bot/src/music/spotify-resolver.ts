/**
 * Spotify URL support: metadata from the Web API, audio from the configured
 * playback sources. Spotify audio is never streamed — a track/album/playlist/
 * artist URL resolves to metadata, and each track then finds its best
 * playable match through Lavalink search (`title artist`).
 *
 * Linked users resolve through their existing Spotify OAuth token. App tokens
 * are used only for public catalogue objects (tracks, albums and artists),
 * never as a way to read a user's playlist. Public playlists for unlinked
 * users use the data exposed by Spotify's public playlist page as a best-
 * effort fallback.
 */
import {
  baseTitleOf,
  introducedHardVariants,
  rankSpotifyResults,
  recordingTitleKey,
  requestedVariantsOf,
  searchSpotifySuggestions as sharedSpotifySuggestions,
  spotifyApiGet,
  spotifyAppToken,
  spotifyTrack,
  UpstreamError,
  ValidationError,
  type SpotifyCredentials,
  type SpotifySearchHit,
  type SpotifySearchKind,
  type SpotifySearchPage,
} from '@discord-music/shared';

import { z } from 'zod';

import { getEnv } from '../config/env.js';
import { getLogger } from '../lib/logger.js';
import type { SpotifyService } from '../services/spotify-service.js';

import { unusableSpotifyEntry, type LeftOutSong } from './left-out.js';
import { sharedCacheKey, type SharedCacheTier } from './shared-cache.js';

const logger = getLogger('spotify');

const ARTIST_TRACK_LIMIT = 10;

const URL_PATTERN =
  /^https?:\/\/open\.spotify\.com\/(?:intl-[a-z]{2}\/)?(track|album|playlist|artist)\/([A-Za-z0-9]+)/u;

export interface SpotifyTrackMeta {
  readonly title: string;
  readonly artist: string;
  readonly durationMs: number;
  readonly artworkUrl: string | null;
  readonly isrc: string | null;
  /**
   * Album name, when the source supplies one. A weak but real matching signal:
   * a soundtrack album name appearing in a YouTube channel or title is
   * evidence the upload is the release rather than a scene from the film.
   * Null for the public-embed fallback, which renders no album names.
   */
  readonly album: string | null;
  /**
   * Canonical Spotify identity. This — not the playback provider's page — is
   * what the listener sees everywhere a Spotify-originated track is shown.
   * Null only for the public-embed fallback, which renders no track ids.
   */
  readonly spotifyId: string | null;
  readonly spotifyUrl: string | null;
}

export interface SpotifyResolution {
  /**
   * The first page of tracks — enough to start playback. A large collection
   * deliberately does not wait for its whole track list here: paging a
   * thousand-track playlist is seconds of latency in front of the first note.
   */
  readonly tracks: readonly SpotifyTrackMeta[];
  /** Set for album/playlist/artist URLs. */
  readonly collectionName: string | null;
  /**
   * Everything after {@link tracks}, fetched on demand once playback is under
   * way. Absent when the first page already held the entire collection.
   */
  readonly more?: (() => Promise<readonly SpotifyTrackMeta[]>) | undefined;
  /**
   * The source could not hand over the whole playlist. Only the public embed
   * sets this: it returns one 100-track page and ignores `offset` entirely, so
   * the rest of a longer playlist is unreachable without user authorisation.
   */
  readonly truncated?: boolean;
  /**
   * Entries that cannot be played (podcasts, local files, removed songs).
   * {@link more} adds to it, so read it once that has settled.
   */
  readonly leftOut?: readonly LeftOutSong[];
}

/** First-page size for paged collections; also Spotify's own page maximum. */
const PLAYLIST_PAGE_SIZE = 50;
const ALBUM_PAGE_SIZE = 50;
/** Parallel page fetches when expanding the tail of a collection. */
const PAGE_CONCURRENCY = 4;

/** Run `task` over `items` with a bounded number of concurrent calls, in order. */
async function mapBounded<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item === undefined) return;
      results[index] = await task(item);
    }
  };
  await Promise.all(
    Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, () => worker()),
  );
  return results;
}

export function isSpotifyUrl(input: string): boolean {
  return URL_PATTERN.test(input);
}

/** True for an open.spotify.com URL, including malformed/unsupported ones. */
export function isSpotifyWebUrl(input: string): boolean {
  try {
    const parsed = new URL(input);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
      ? parsed.hostname === 'open.spotify.com'
      : false;
  } catch {
    return false;
  }
}

export type { SpotifySearchHit, SpotifySearchKind, SpotifySearchPage };
export { rankSpotifyResults };

/**
 * This deployment's Spotify app credentials.
 *
 * Read here and passed down rather than reached for inside the shared search:
 * the command router has its own environment and its own copy of these, and a
 * shared module that read one app's config would be wrong for the other.
 */
function spotifyCredentials(): SpotifyCredentials {
  const env = getEnv();
  if (env.SPOTIFY_CLIENT_ID === undefined || env.SPOTIFY_CLIENT_SECRET === undefined) {
    throw new UpstreamError(
      'Spotify links need SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET configured.',
    );
  }
  return { clientId: env.SPOTIFY_CLIENT_ID, clientSecret: env.SPOTIFY_CLIENT_SECRET };
}

export function isSpotifyConfigured(): boolean {
  const env = getEnv();
  return env.SPOTIFY_CLIENT_ID !== undefined && env.SPOTIFY_CLIENT_SECRET !== undefined;
}

function playlistTrackLimit(): number {
  return getEnv().SPOTIFY_PLAYLIST_MAX_TRACKS;
}

async function catalogueGet<T>(path: string): Promise<T> {
  return spotifyApiGet<T>(path, await spotifyAppToken(spotifyCredentials()));
}

interface RawTrack {
  readonly id?: string;
  readonly name: string;
  readonly duration_ms: number;
  /** Absent on podcast episodes, which a playlist is allowed to contain. */
  readonly artists?: readonly { readonly name: string }[];
  readonly album?: {
    readonly name?: string;
    readonly images?: readonly { readonly url: string }[];
  };
  readonly external_ids?: { readonly isrc?: string };
  readonly external_urls?: { readonly spotify?: string };
  /** `spotify:track:<id>` — how the embed's state JSON identifies a track. */
  readonly uri?: string;
  readonly is_local?: boolean;
}

/** The track id, from whichever field this payload carries it in. */
function spotifyIdOf(track: RawTrack): string | null {
  if (track.id !== undefined && track.id.length > 0) return track.id;
  const fromUri = /^spotify:track:([A-Za-z0-9]+)$/u.exec(track.uri ?? '');
  return fromUri?.[1] ?? null;
}

function toMeta(track: RawTrack, artworkFallback: string | null = null): SpotifyTrackMeta {
  const spotifyId = spotifyIdOf(track);
  return {
    title: track.name,
    artist: (track.artists ?? []).map((artist) => artist.name).join(', '),
    durationMs: track.duration_ms,
    artworkUrl: track.album?.images?.[0]?.url ?? artworkFallback,
    isrc: track.external_ids?.isrc ?? null,
    album: track.album?.name ?? null,
    spotifyId,
    spotifyUrl:
      track.external_urls?.spotify ??
      (spotifyId === null ? null : `https://open.spotify.com/track/${spotifyId}`),
  };
}

interface PlaylistPage {
  /**
   * Spotify names the entry's payload `track`. `item` is tolerated because an
   * earlier revision of this file asked for that key and it costs nothing to
   * accept both rather than silently drop every row if it ever comes back.
   */
  readonly items?: readonly ({
    readonly track?: RawTrack | null;
    readonly item?: RawTrack | null;
  } | null)[];
  readonly next: string | null;
  readonly total?: number;
}

function playablePlaylistTracks(
  page: PlaylistPage,
  offset: number,
  leftOut: LeftOutSong[],
): RawTrack[] {
  if (page.items === undefined) {
    // Spotify returns playlist metadata but deliberately omits items for
    // playlists that the token holder does not own/collaborate on.
    throw new ValidationError('Spotify did not provide items for that playlist.');
  }
  return page.items.flatMap((entry, index) => {
    const track = spotifyTrack(entry);
    // A playlist may hold podcast episodes and local files. Neither carries the
    // artist list `toMeta` needs, and neither is playable from a search.
    if (track == null || track.is_local === true || track.artists === undefined) {
      leftOut.push(unusableSpotifyEntry(track, offset + index + 1));
      return [];
    }
    return [track];
  });
}

async function linkedPlaylist(id: string, token: string): Promise<SpotifyResolution> {
  const limit = playlistTrackLimit();
  // Current Development Mode playlist endpoint; responses tolerate legacy keys.
  const itemsPath = (offset: number): string =>
    `/playlists/${id}/items?limit=${String(PLAYLIST_PAGE_SIZE)}&offset=${String(offset)}`;

  // Name and first page are independent lookups — no reason to serialise them.
  const [playlist, firstPage] = await Promise.all([
    spotifyApiGet<{ readonly name: string }>(`/playlists/${id}?fields=name`, token),
    spotifyApiGet<PlaylistPage>(itemsPath(0), token),
  ]);

  const leftOut: LeftOutSong[] = [];
  const first = playablePlaylistTracks(firstPage, 0, leftOut).slice(0, limit);
  const total = Math.min(firstPage.total ?? first.length, limit);
  const tailOffsets: number[] = [];
  for (let offset = PLAYLIST_PAGE_SIZE; offset < total; offset += PLAYLIST_PAGE_SIZE) {
    tailOffsets.push(offset);
  }

  return {
    tracks: first.map((track) => toMeta(track)),
    collectionName: playlist.name,
    leftOut,
    more:
      tailOffsets.length === 0
        ? undefined
        : async () => {
            // Offsets are known up front, so the tail pages go out in parallel
            // instead of one `next` hop at a time.
            const pages = await mapBounded(tailOffsets, PAGE_CONCURRENCY, (offset) =>
              spotifyApiGet<PlaylistPage>(itemsPath(offset), token),
            );
            return pages
              .flatMap((page, index) =>
                playablePlaylistTracks(page, tailOffsets[index] ?? 0, leftOut),
              )
              .slice(0, Math.max(0, limit - first.length))
              .map((track) => toMeta(track));
          },
  };
}

function objectTracks(value: unknown, output: RawTrack[], limit: number): void {
  if (output.length >= limit || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const entry of value) objectTracks(entry, output, limit);
    return;
  }
  const object = value as Record<string, unknown>;
  const candidate = object.item ?? object.track;
  if (candidate !== undefined) objectTracks(candidate, output, limit);
  const name = object.name;
  const artists = object.artists;
  const duration = object.duration_ms;
  if (
    typeof name === 'string' &&
    typeof duration === 'number' &&
    Array.isArray(artists) &&
    artists.every(
      (artist) =>
        artist !== null &&
        typeof artist === 'object' &&
        typeof (artist as { name?: unknown }).name === 'string',
    )
  ) {
    output.push(object as unknown as RawTrack);
    return;
  }
  for (const child of Object.values(object)) objectTracks(child, output, limit);
}

function htmlText(value: string): string {
  return value
    .replace(/<[^>]*>/gu, '')
    .replace(/&nbsp;/giu, ' ')
    .replace(/&amp;/giu, '&')
    .replace(/&quot;/giu, '"')
    .replace(
      /&#(?:x([0-9a-f]+)|([0-9]+));/giu,
      (_match, hex: string | undefined, decimal: string | undefined) =>
        String.fromCodePoint(Number.parseInt(hex ?? decimal ?? '0', hex === undefined ? 10 : 16)),
    )
    .trim();
}

function durationMs(value: string): number | null {
  const parts = value.trim().split(':').map(Number);
  if (parts.length !== 2 || parts.some((part) => !Number.isFinite(part))) return null;
  const [minutes, seconds] = parts;
  if (minutes === undefined || seconds === undefined) return null;
  return (minutes * 60 + seconds) * 1000;
}

/** Spotify's public embed is server-rendered as a numbered h3/h4 track list. */
function embedTracks(html: string, limit: number, artworkUrl: string | null): SpotifyTrackMeta[] {
  const tracks: SpotifyTrackMeta[] = [];
  const pattern =
    /<h3[^>]*>([\s\S]*?)<\/h3>[\s\S]{0,2000}?<h4[^>]*>([\s\S]*?)<\/h4>[\s\S]{0,2000}?\b(\d{1,2}:\d{2})\b/giu;
  for (const match of html.matchAll(pattern)) {
    const title = htmlText(match[1] ?? '');
    const artist = htmlText(match[2] ?? '');
    const duration = durationMs(match[3] ?? '');
    if (title.length === 0 || artist.length === 0 || duration === null) continue;
    tracks.push({
      title,
      artist,
      durationMs: duration,
      artworkUrl,
      isrc: null,
      // The embed renders no album name; the matcher treats null as "unknown"
      // rather than "no album", so this costs a signal and never misleads.
      album: null,
      spotifyId: null,
      spotifyUrl: null,
    });
    if (tracks.length >= limit) break;
  }
  return tracks;
}

function metaContent(html: string, property: string): string | null {
  const escaped = property.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const propertyFirst = new RegExp(
    `<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["']`,
    'iu',
  );
  const contentFirst = new RegExp(
    `<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["']`,
    'iu',
  );
  const value = propertyFirst.exec(html)?.[1] ?? contentFirst.exec(html)?.[1];
  return value === undefined ? null : htmlText(value);
}

/**
 * The public embed page is scraped, not called, so it keeps its own budget
 * rather than borrowing the Web API's.
 */
const EMBED_TIMEOUT_MS = 10_000;

async function fetchEmbedPage(id: string, offset: number): Promise<string> {
  const url = new URL(`https://open.spotify.com/embed/playlist/${id}`);
  if (offset > 0) url.searchParams.set('offset', String(offset));
  const response = await fetch(url, {
    headers: { Accept: 'text/html', 'User-Agent': 'discord-music-platform/0.1' },
    signal: AbortSignal.timeout(EMBED_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  return response.text();
}

function pageSignature(tracks: readonly SpotifyTrackMeta[]): string {
  return tracks.map((track) => `${track.title}\u0000${track.artist}`).join('\u0001');
}

/** Serialised embed state, for a deployment that ships JSON instead of rows. */
function embedStateTracks(html: string, limit: number): RawTrack[] {
  const tracks: RawTrack[] = [];
  const scriptPattern = /<script[^>]*type=["']application\/json["'][^>]*>([\s\S]*?)<\/script>/giu;
  for (const match of html.matchAll(scriptPattern)) {
    try {
      objectTracks(JSON.parse(match[1] ?? ''), tracks, limit);
    } catch {
      // A non-state JSON script is expected on the page.
    }
    if (tracks.length >= limit) break;
  }
  return tracks;
}

/**
 * Public embed fallback. The embed is an official, unauthenticated Spotify
 * page and supplies metadata only; audio still comes from Lavalink searches.
 * Only the first page is fetched up front — the rest arrives through `more()`.
 */
async function publicPlaylist(id: string): Promise<SpotifyResolution> {
  const limit = playlistTrackLimit();

  let html: string;
  try {
    html = await fetchEmbedPage(id, 0);
  } catch (error) {
    logger.debug({ err: error, id }, 'Public Spotify playlist fallback failed');
    throw new ValidationError('That Spotify playlist is private or inaccessible.');
  }

  const artwork = metaContent(html, 'og:image');
  const collectionName = metaContent(html, 'og:title');
  const firstPage = embedTracks(html, limit, artwork);

  if (firstPage.length === 0) {
    const stateTracks = embedStateTracks(html, limit);
    if (stateTracks.length === 0) {
      throw new ValidationError(
        "I couldn't retrieve the public track list for that Spotify playlist right now.",
      );
    }
    return {
      tracks: stateTracks.slice(0, limit).map((track) => toMeta(track, artwork)),
      collectionName,
      truncated: stateTracks.length >= PLAYLIST_PAGE_SIZE && stateTracks.length < limit,
    };
  }

  // A short first page means the embed rendered the whole public track list.
  if (firstPage.length < 50 || firstPage.length >= limit) {
    return {
      tracks: firstPage,
      collectionName,
      truncated: firstPage.length >= PLAYLIST_PAGE_SIZE && firstPage.length < limit,
    };
  }

  return {
    tracks: firstPage,
    collectionName,
    // A full page means Spotify capped the embed rather than reaching the end.
    // The walk below is kept in case `offset` starts working again, but as of
    // now it returns the same page every time and stops on the first repeat.
    truncated: firstPage.length >= PLAYLIST_PAGE_SIZE,
    // Offsets must still be walked one at a time: the embed exposes no total,
    // so a short or repeated page is the only stop condition. This now runs
    // after playback has started, so the walk is off the critical path.
    more: async () => {
      const collected: SpotifyTrackMeta[] = [];
      let lastPageSignature = pageSignature(firstPage);
      let offset = firstPage.length;

      while (firstPage.length + collected.length < limit) {
        let page: string;
        try {
          page = await fetchEmbedPage(id, offset);
        } catch (error) {
          logger.debug({ err: error, id, offset }, 'Public Spotify playlist expansion stopped');
          break;
        }
        const rendered = embedTracks(
          page,
          limit - firstPage.length - collected.length,
          metaContent(page, 'og:image') ?? artwork,
        );
        const signature = pageSignature(rendered);
        // An embed deployment that ignores `offset` repeats itself; stop rather
        // than queue the same tracks twice.
        if (rendered.length === 0 || signature === lastPageSignature) break;

        collected.push(...rendered);
        lastPageSignature = signature;
        offset += rendered.length;
        // A short page means the rest of the public list was rendered.
        if (rendered.length < 50) break;
      }
      return collected;
    },
  };
}

/** Resolve any supported Spotify URL into track metadata. */
export async function resolveSpotifyUrl(
  url: string,
  discordId: string,
  spotify: SpotifyService,
): Promise<SpotifyResolution> {
  const match = URL_PATTERN.exec(url);
  if (match === null) throw new ValidationError('Unsupported Spotify link.');
  const [, kind, id] = match as unknown as [string, string, string];

  const token = await spotify.accessTokenForPlayback(discordId);
  // A linked user reads through their own token; everyone else gets the app
  // token, which covers the public catalogue but not playlist items.
  const get = async <T>(path: string): Promise<T> =>
    token === null ? catalogueGet<T>(path) : spotifyApiGet<T>(path, token);

  switch (kind) {
    case 'track': {
      const track = await get<RawTrack>(`/tracks/${id}`);
      return { tracks: [toMeta(track)], collectionName: null };
    }
    case 'album': {
      const limit = playlistTrackLimit();
      const tracksPath = (offset: number): string =>
        `/albums/${id}/tracks?limit=${String(ALBUM_PAGE_SIZE)}&offset=${String(offset)}`;

      interface AlbumPage {
        readonly items: RawTrack[];
        readonly total?: number;
      }
      // Album metadata and its first track page are independent lookups.
      const [album, firstPage] = await Promise.all([
        get<{ name: string; images?: { url: string }[] }>(`/albums/${id}`),
        get<AlbumPage>(tracksPath(0)),
      ]);

      const artwork = album.images?.[0]?.url ?? null;
      const first = firstPage.items.slice(0, limit);
      const total = Math.min(firstPage.total ?? first.length, limit);
      const tailOffsets: number[] = [];
      for (let offset = ALBUM_PAGE_SIZE; offset < total; offset += ALBUM_PAGE_SIZE) {
        tailOffsets.push(offset);
      }

      return {
        tracks: first.map((track) => toMeta(track, artwork)),
        collectionName: album.name,
        more:
          tailOffsets.length === 0
            ? undefined
            : async () => {
                const pages = await mapBounded(tailOffsets, PAGE_CONCURRENCY, (offset) =>
                  get<AlbumPage>(tracksPath(offset)),
                );
                return pages
                  .flatMap((page) => page.items)
                  .slice(0, Math.max(0, limit - first.length))
                  .map((track) => toMeta(track, artwork));
              },
      };
    }
    case 'playlist': {
      if (token === null) return publicPlaylist(id);
      try {
        return await linkedPlaylist(id, token);
      } catch (error) {
        // Since February 2026 Spotify only returns playlist items to an owner
        // or collaborator. A linked listener can still play a public playlist
        // through the same no-login public metadata fallback as anyone else.
        if (error instanceof ValidationError) return publicPlaylist(id);
        throw error;
      }
    }
    case 'artist': {
      const artist = await get<{ name: string }>(`/artists/${id}`);
      // `/artists/{id}/top-tracks` was removed in February 2026. Search is
      // capped at ten results, which is exactly the size we present here.
      const top = await get<{ tracks: { items: RawTrack[] } }>(
        `/search?type=track&limit=10&q=${encodeURIComponent(`artist:${artist.name}`)}`,
      );
      return {
        tracks: top.tracks.items.slice(0, ARTIST_TRACK_LIMIT).map((track) => toMeta(track)),
        collectionName: `${artist.name} — top tracks`,
      };
    }
    default:
      throw new ValidationError('Unsupported Spotify link.');
  }
}

/**
 * The Spotify page for a recording we are playing from somewhere else.
 *
 * Purely for the "listen on" links — this never feeds playback, because Spotify
 * audio cannot be streamed. Returns null when Spotify is unconfigured or has
 * nothing matching, so a missing link is never an error.
 */
export async function searchSpotifyTrack(title: string, artist: string): Promise<string | null> {
  if (!isSpotifyConfigured()) return null;

  const query = encodeURIComponent(`${title} ${artist}`.trim());
  try {
    const page = await catalogueGet<{
      readonly tracks?: {
        readonly items?: readonly { readonly external_urls?: { readonly spotify?: string } }[];
      };
    }>(`/search?q=${query}&type=track&limit=1`);
    return page.tracks?.items?.[0]?.external_urls?.spotify ?? null;
  } catch (error) {
    logger.debug({ err: error, title }, 'Spotify link lookup failed');
    return null;
  }
}

/* ---------------------------------------------------- free-text search --- */

/**
 * Match tiers, spaced far enough apart that no tiebreaker can cross tiers:
 * an exact name beats title+artist beats "all words present" beats a partial
 * overlap, no matter how popular the weaker match is.
 */

/** The single most relevant result, or null when nothing credibly matches. */
export function pickBestSpotifyResult(
  query: string,
  page: SpotifySearchPage,
): SpotifySearchHit | null {
  return rankSpotifyResults(query, page)[0] ?? null;
}

/**
 * A search result, plus the track itself when the result is a track.
 *
 * `/search` answers with whole track objects — runtime, ISRC, album and art —
 * so a free-text `/play` that lands on a track already holds everything
 * `/tracks/{id}` would return. Fetching it again cost a Spotify round trip,
 * and the linked-account database read in front of it, on every such `/play`.
 */
export interface SpotifySearchMatch extends SpotifySearchHit {
  readonly track?: SpotifyTrackMeta;
}

/** Whether a search item is a whole track, not just the slice ranking reads. */
function isWholeTrack(value: unknown): value is RawTrack {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { readonly name?: unknown; readonly duration_ms?: unknown };
  return typeof candidate.name === 'string' && typeof candidate.duration_ms === 'number';
}

/** {@link pickBestSpotifyResult}, keeping the matched track's own details. */
export function bestSpotifyMatch(
  query: string,
  page: SpotifySearchPage,
): SpotifySearchMatch | null {
  const best = pickBestSpotifyResult(query, page);
  if (best?.kind !== 'track') return best;

  const raw: unknown = page.tracks?.items?.find(
    (item) => item?.external_urls?.spotify === best.url,
  );
  // Without a runtime there is nothing to match playback against; fetching the
  // track properly beats guessing.
  return isWholeTrack(raw) ? { ...best, track: toMeta(raw) } : best;
}

async function searchPage(query: string, spotifyQuery = query): Promise<SpotifySearchPage> {
  return catalogueGet<SpotifySearchPage>(
    `/search?type=track,album,artist,playlist&limit=10&q=${encodeURIComponent(spotifyQuery)}`,
  );
}

/**
 * Optional Redis L2 shared across containers. Module-level because the search
 * is a module-level function; set once by the music manager.
 */
let sharedTier: SharedCacheTier | undefined;

export function setSharedSpotifySearchCache(tier: SharedCacheTier | undefined): void {
  sharedTier = tier;
}

/**
 * How long a match is trusted. Spotify's ranking of a typed phrase to a track
 * is stable for days, and the hit carries only identity and metadata (never an
 * encoded track), so six hours is cheap insurance against a stale relabel.
 * SHARED_CACHE_VERSION is deliberately not bumped: a new kind adds keys and
 * changes no existing value's shape, so old and new containers can share the
 * namespace during a rolling deploy. The kind is `spotify-search-v4` because
 * older kinds held variant mismatches (see SharedCacheKind).
 */
const SEARCH_TTL_MS = 6 * 60 * 60 * 1000;

/**
 * "Spotify answered, nothing credible" is remembered in this process only, and
 * briefly. It is a legitimate answer, but sharing it fleet-wide would let one
 * odd ranking suppress a catalogue hit in every container, so L2 never sees it.
 * The one exception is a variant refusal, see {@link REFUSAL_TTL_MS}.
 */
const NO_MATCH_TTL_MS = 3 * 60 * 1000;

/**
 * A refusal (Spotify's page held only an unrequested variant of the queried
 * song, see {@link refuseUnrequestedVariant}) is different from a plain "no
 * match": it rests on a catalogue entry Spotify positively returned, not on an
 * empty or odd-looking page, so one bad ranking cannot fabricate it. It is
 * shared fleet-wide so the other six bots, and this one after three minutes,
 * stop paying two Spotify calls plus the fall-through (Pasoori: ~3.9 s). Thirty
 * minutes: a market's catalogue does not gain a missing recording that fast,
 * yet a wrongly shared refusal only costs a detour through Deezer/YouTube (the
 * song still plays) and clears within the hour. Far shorter than the 6 h of a
 * hit, which is a positive identity. A plain "no match" stays in this process
 * for three minutes: an empty page can be a Spotify blip and must not be
 * amplified across containers. A refusal reached through a failed original
 * lookup (provisional) is never shared either.
 */
const REFUSAL_TTL_MS = 30 * 60 * 1000;

const SEARCH_CACHE_MAX_ENTRIES = 500;

const searchCache = new Map<
  string,
  {
    readonly value: SpotifySearchMatch | null;
    readonly expiresAt: number;
    /** False for an unconfirmed (provisional) answer; see {@link searchSpotifyBestSettled}. */
    readonly settled: boolean;
  }
>();

/**
 * Drop this process's Spotify search answers; returns how many. Settled answers
 * also live in the shared tier. In-flight requests are left alone.
 */
export function clearLocalSpotifySearchCache(): number {
  const size = searchCache.size;
  searchCache.clear();
  return size;
}

/** Identical concurrent queries in one process share one Spotify request. */
const searchInFlight = new Map<string, Promise<SearchOutcome>>();

/** What a Spotify search yielded; `failed` is kept apart so it is never cached. */
type SearchOutcome =
  | {
      readonly status: 'answered';
      readonly match: SpotifySearchMatch | null;
      /** An unconfirmed variant: kept briefly in L1 only, like "no match". */
      readonly provisional?: boolean;
      /** Null because an unrequested variant was refused, not because nothing matched. */
      readonly refused?: boolean;
    }
  | { readonly status: 'failed' };

const refusalSchema = z.object({ refused: z.literal(true) });

const searchMatchSchema = z.object({
  kind: z.enum(['track', 'album', 'artist', 'playlist']),
  url: z.string(),
  name: z.string(),
  artist: z.string().nullable(),
  track: z
    .object({
      title: z.string(),
      artist: z.string(),
      durationMs: z.number(),
      artworkUrl: z.string().nullable(),
      isrc: z.string().nullable(),
      album: z.string().nullable(),
      spotifyId: z.string().nullable(),
      spotifyUrl: z.string().nullable(),
    })
    .optional(),
});

/**
 * The cache key for a typed query: trimmed, case-folded and with whitespace
 * runs collapsed, and nothing more. Words such as "slowed", "live" or "remix"
 * select a different recording, and punctuation can too ("Song (Live)"), so
 * none of it is stripped.
 */
export function normaliseSpotifySearchQuery(query: string): string {
  return query.trim().replace(/\s+/gu, ' ').toLowerCase();
}

function storeSearch(
  key: string,
  value: SpotifySearchMatch | null,
  expiresAt: number,
  settled = true,
): void {
  searchCache.delete(key);
  if (searchCache.size >= SEARCH_CACHE_MAX_ENTRIES) {
    const oldest = searchCache.keys().next();
    if (oldest.done !== true) searchCache.delete(oldest.value);
  }
  searchCache.set(key, { value, expiresAt, settled });
}

/** Test seam: drops the memoised answers and the shared tier. */
export function clearSpotifySearchCache(): void {
  searchCache.clear();
  searchInFlight.clear();
  sharedTier = undefined;
}

/**
 * When the best hit is a variant nobody asked for ("Song (Acoustic)" for a
 * plain "Song Artist"), the original may simply have been missing from the
 * first page of results. Look once more for the title without its version
 * marker and take that hit only if it is the same song by the same primary
 * artist with no unrequested variant; otherwise keep the first answer. "Same
 * song" is `recordingTitleKey`, so "Titanium (feat. Sia)" and "Hotel California
 * - 2013 Remaster" count as the original, "Titanium Heart" does not.
 *
 * Skipped when the query asked for any version at all, and when stripping the
 * marker leaves the title unchanged ("Live Forever" is the real name). Never
 * throws. `provisional` is set when the lookup failed, so the caller does not
 * pin the unconfirmed variant for hours.
 *
 * Autocomplete (`searchSpotifySuggestions`) uses the ranking only, with no
 * such lookup, so in the variant-only case its top suggestion can be the
 * variant while /play settles on the original.
 */
async function preferOriginal(
  query: string,
  first: SpotifySearchMatch | null,
  page: SpotifySearchPage,
): Promise<{ readonly match: SpotifySearchMatch | null; readonly provisional: boolean }> {
  const keep = { match: first, provisional: false };
  if (first?.kind !== 'track') return keep;
  const requested = requestedVariantsOf(query);
  if (requested.size > 0) return keep;
  if (introducedHardVariants(first.name, requested).length === 0) return keep;

  const baseTitle = baseTitleOf(first.name);
  if (baseTitle.length === 0 || baseTitle.toLowerCase() === first.name.trim().toLowerCase()) {
    return keep;
  }
  const rawFirst = page.tracks?.items?.find((item) => item?.external_urls?.spotify === first.url);
  const primaryArtist = rawFirst?.artists?.[0]?.name?.trim() ?? '';
  const refined = `${baseTitle} ${primaryArtist}`.trim();
  try {
    // Spotify gets field filters (an exact title, not a fuzzy phrase); the
    // ranking reads the plain words.
    const filtered = `track:${baseTitle}${primaryArtist === '' ? '' : ` artist:${primaryArtist}`}`;
    const better = bestSpotifyMatch(refined, await searchPage(refined, filtered));
    if (
      better?.kind === 'track' &&
      introducedHardVariants(better.name, requested).length === 0 &&
      recordingTitleKey(better.name) === recordingTitleKey(baseTitle) &&
      (primaryArtist === '' ||
        (better.artist ?? '').toLowerCase().includes(primaryArtist.toLowerCase()))
    ) {
      return { match: better, provisional: false };
    }
  } catch (error) {
    logger.debug({ err: error, query }, 'Spotify original-recording lookup failed');
    return { match: first, provisional: true };
  }
  return keep;
}

/**
 * Whether the typed text says more than the hit's own title: words left over
 * once the title's words are removed are, in practice, the artist
 * ("Pasoori Ali Sethi" against "Pasoori (Acoustic)").
 */
function namesMoreThanTitle(query: string, hitName: string): boolean {
  const words = (value: string): string[] =>
    value
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .split(/\s+/u)
      .filter((word) => word.length > 0);
  const title = new Set(words(hitName));
  return words(query).some((word) => !title.has(word));
}

/**
 * The last word on a Spotify identity for a typed query: refuses a version
 * nobody asked for.
 *
 * Spotify's catalogue is per market and does not always hold the recording the
 * user means (Coke Studio's "Pasoori" is absent from the IN catalogue; only
 * "Pasoori (Acoustic)" by the same artists is there). When the query names an
 * artist, asks for no version, and what survives ranking and the original
 * lookup is still a variant, adopting it plays the wrong recording with full
 * Spotify authority. Answering null instead hands the query to the Deezer /
 * Apple identification and then query-as-identity, where YouTube can find the
 * real upload.
 *
 * Deliberately limited to queries that name more than the title: for a bare
 * "Song" with only "Song (Acoustic)" on offer there is no artist to hold the
 * recording against, so the variant is still the best available answer (as in
 * 23607a1). Plain originals by OTHER artists never reach this point: ranking
 * drops them because their credits do not cover the queried artist words.
 */
function refuseUnrequestedVariant(
  query: string,
  match: SpotifySearchMatch | null,
): SpotifySearchMatch | null {
  if (match === null || (match.kind !== 'track' && match.kind !== 'album')) return match;
  const requested = requestedVariantsOf(query);
  if (requested.size > 0) return match;
  if (introducedHardVariants(match.name, requested).length === 0) return match;
  return namesMoreThanTitle(query, match.name) ? null : match;
}

/** One Spotify request, with "no match" and "request failed" told apart. */
async function searchSpotifyUncached(query: string): Promise<SearchOutcome> {
  try {
    const page = await searchPage(query);
    const original = await preferOriginal(query, bestSpotifyMatch(query, page), page);
    // After the original lookup, so a failed lookup (variant kept
    // provisionally) is refused too. A confirmed refusal is shared for
    // REFUSAL_TTL_MS; a provisional one stays short and local (see
    // searchAndRemember).
    const best = refuseUnrequestedVariant(query, original.match);
    const provisional = original.provisional;
    const refused = original.match !== null && best === null;
    logger.debug(
      best === null
        ? { query, matched: false }
        : { query, matched: true, kind: best.kind, name: best.name },
      'Spotify free-text search',
    );
    return { status: 'answered', match: best, provisional, refused };
  } catch (error) {
    logger.debug({ err: error, query }, 'Spotify free-text search failed');
    return { status: 'failed' };
  }
}

async function searchAndRemember(query: string, key: string): Promise<SearchOutcome> {
  const outcome = await searchSpotifyUncached(query);
  if (outcome.status === 'failed') return outcome;
  if (outcome.provisional === true) {
    storeSearch(key, outcome.match, Date.now() + NO_MATCH_TTL_MS, false);
  } else if (outcome.match === null && outcome.refused === true) {
    storeSearch(key, null, Date.now() + REFUSAL_TTL_MS);
    sharedTier?.write(sharedCacheKey('spotify-refusal-v1', key), { refused: true }, REFUSAL_TTL_MS);
  } else if (outcome.match === null) {
    // Unsettled: an empty page can be a blip, so it must not seed anything
    // long-lived (the typed-query alias) either.
    storeSearch(key, null, Date.now() + NO_MATCH_TTL_MS, false);
  } else {
    storeSearch(key, outcome.match, Date.now() + SEARCH_TTL_MS);
    sharedTier?.write(sharedCacheKey('spotify-search-v4', key), outcome.match, SEARCH_TTL_MS);
  }
  return outcome;
}

/**
 * Search the Spotify catalogue for whatever `query` most plausibly names —
 * a track, an album, an artist or a playlist.
 *
 * Returns null when Spotify is unconfigured, unreachable, or has no credible
 * match, so the caller can always fall back to a plain provider search.
 *
 * Matches are cached in memory and in Redis (client-credentials search is not
 * per-user). Failures are never cached, so a Spotify blip cannot turn into
 * hours of fall-through for a song.
 */
export async function searchSpotifyBest(query: string): Promise<SpotifySearchMatch | null> {
  return (await searchSpotifyBestSettled(query)).match;
}

/** A Spotify answer, and whether it can be trusted as the final word for this query. */
export interface SettledSpotifyMatch {
  readonly match: SpotifySearchMatch | null;
  /**
   * False when the answer stands on a failed or unconfirmed step: the request
   * failed, the original-recording lookup failed (provisional), or Spotify
   * answered with nothing credible (an empty page can be a blip). A confirmed
   * variant refusal, a hit and unconfigured Spotify are settled.
   *
   * A caller that derives something long-lived from the answer (the
   * typed-query alias) must not do so from an unsettled one: it would freeze a
   * transient outage's fall-through for hours.
   */
  readonly settled: boolean;
}

/**
 * {@link searchSpotifyBest} plus whether the answer is settled. The plain
 * function delegates here, so autocomplete and other callers are unchanged.
 */
export async function searchSpotifyBestSettled(query: string): Promise<SettledSpotifyMatch> {
  if (!isSpotifyConfigured()) return { match: null, settled: true };

  const key = normaliseSpotifySearchQuery(query);
  const local = searchCache.get(key);
  if (local !== undefined && local.expiresAt > Date.now()) {
    return { match: local.value, settled: local.settled };
  }

  if (sharedTier !== undefined) {
    // Both keys are asked at once: a refusal is stored under its own kind, and
    // a second serial read would add a Redis round trip to every L1 miss.
    const [shared, refusal] = await Promise.all([
      sharedTier.read(sharedCacheKey('spotify-search-v4', key), (raw) => {
        const parsed = searchMatchSchema.safeParse(raw);
        return parsed.success ? (parsed.data as SpotifySearchMatch) : undefined;
      }),
      sharedTier.read(sharedCacheKey('spotify-refusal-v1', key), (raw) =>
        refusalSchema.safeParse(raw).success ? true : undefined,
      ),
    ]);
    if (shared !== undefined) {
      storeSearch(key, shared.value, shared.expiresAt);
      return { match: shared.value, settled: true };
    }
    if (refusal !== undefined) {
      storeSearch(key, null, refusal.expiresAt);
      return { match: null, settled: true };
    }
  }

  // The in-flight promise never rejects, so a failure cannot be cached or
  // leave an unhandled rejection behind.
  let pending = searchInFlight.get(key);
  if (pending === undefined) {
    pending = searchAndRemember(query, key).finally(() => {
      searchInFlight.delete(key);
    });
    searchInFlight.set(key, pending);
  }
  const outcome = await pending;
  return outcome.status === 'answered'
    ? {
        match: outcome.match,
        settled:
          outcome.provisional !== true && (outcome.match !== null || outcome.refused === true),
      }
    : { match: null, settled: false };
}

/**
 * Ranked Spotify suggestions for search-as-you-type.
 *
 * A thin wrapper over the shared search, which the command router also calls.
 * One ranking, one dedupe, one opinion about what a good match is — the two
 * must not drift, because a suggestion's value is what actually gets played.
 */
export async function searchSpotifySuggestions(
  query: string,
): Promise<readonly SpotifySearchHit[]> {
  if (!isSpotifyConfigured()) return [];
  return sharedSpotifySuggestions(spotifyCredentials(), query);
}
