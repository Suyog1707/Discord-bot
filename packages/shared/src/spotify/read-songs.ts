/**
 * Reading the songs of a Spotify playlist, or of Liked Songs.
 *
 * A sync deletes what Spotify no longer lists, so the answer also says whether
 * the whole list was seen.
 */
import { LIMITS } from '../constants/index.js';
import { UpstreamError } from '../errors/index.js';
import { spotifyTrack } from './response.js';

/** Stands for the user's Liked Songs where a playlist id is expected. */
export const LIKED_SONGS_ID = 'liked-songs';

/** One song of a Spotify playlist, in playlist order. */
export interface SpotifySong {
  readonly spotifyId: string;
  readonly title: string;
  readonly author: string;
  readonly durationMs: number;
  readonly uri: string | null;
  readonly artworkUrl: string | null;
}

export type SkipReason = 'playlist_full' | 'local_file' | 'not_music' | 'unavailable';

export interface SkippedSong {
  readonly title: string;
  readonly artist: string;
  readonly reason: SkipReason;
}

export interface SpotifySongList {
  readonly songs: readonly SpotifySong[];
  readonly skipped: readonly SkippedSong[];
  /**
   * False when some of the playlist may not have been seen, or an entry was
   * `unavailable`: the sync then deletes nothing.
   */
  readonly complete: boolean;
  /** Entries Spotify reports beyond the ones read. */
  readonly notRead: number;
}

interface RawTrack {
  readonly id?: string | null;
  readonly name?: string;
  readonly duration_ms?: number;
  readonly artists?: readonly { readonly name: string }[];
  readonly album?: { readonly images?: readonly { readonly url: string }[] };
  readonly external_urls?: { readonly spotify?: string };
  readonly is_local?: boolean;
}

interface RawPage {
  readonly items?: unknown;
  readonly next?: string | null;
  readonly total?: unknown;
}

type RawEntry = { readonly item?: RawTrack | null; readonly track?: RawTrack | null } | null;

const artistNames = (artists: NonNullable<RawTrack['artists']>): string =>
  artists.map((artist) => artist.name).join(', ');

function toSong(track: RawTrack | null): SpotifySong | null {
  if (
    track === null ||
    track.is_local === true ||
    track.id == null ||
    !Array.isArray(track.artists) ||
    typeof track.duration_ms !== 'number'
  ) {
    return null;
  }
  return {
    spotifyId: track.id,
    title: track.name ?? '',
    author: artistNames(track.artists),
    durationMs: track.duration_ms,
    uri: track.external_urls?.spotify ?? `https://open.spotify.com/track/${track.id}`,
    artworkUrl: track.album?.images?.[0]?.url ?? null,
  };
}

/** @param position - Place in the playlist, from 1. */
function toSkipped(track: RawTrack | null, position: number): SkippedSong {
  const reason: SkipReason =
    track?.is_local === true ? 'local_file' : track?.id == null ? 'unavailable' : 'not_music';
  const name = track?.name ?? '';
  return {
    title: name === '' ? `Song number ${String(position)} in the playlist` : name,
    artist: Array.isArray(track?.artists) ? artistNames(track.artists) : '',
    reason,
  };
}

/**
 * @param get - An authorised GET returning the parsed body. It is given an API
 *   path first, then the full `next` URLs Spotify sends.
 * @param maxEntries - Entries to read, usable or not.
 */
export async function readSpotifySongs(
  get: (pathOrUrl: string) => Promise<unknown>,
  spotifyId: string,
  maxEntries: number = LIMITS.QUEUE_MAX_TRACKS,
): Promise<SpotifySongList> {
  let url: string | null =
    spotifyId === LIKED_SONGS_ID
      ? '/me/tracks?limit=50'
      : `/playlists/${encodeURIComponent(spotifyId)}/items?limit=50`;
  const seen = new Set<string>();
  const songs: SpotifySong[] = [];
  const skipped: SkippedSong[] = [];
  let entries = 0;
  // The largest total any page reported: a playlist that shrinks while being
  // read shifts the pages, and must not pass for a complete read.
  let total: number | null = null;
  let cut = false;

  while (url !== null && entries < maxEntries) {
    if (seen.has(url)) throw new UpstreamError('Spotify returned repeated track pages.');
    seen.add(url);
    const page = (await get(url)) as RawPage;
    if (!Array.isArray(page.items)) {
      throw new UpstreamError(
        'Spotify did not provide playlist tracks. In Development Mode, you must own or collaborate on the playlist.',
      );
    }
    if (typeof page.total === 'number') total = Math.max(total ?? 0, page.total);
    const items = page.items as readonly RawEntry[];
    const taken = items.slice(0, maxEntries - entries);
    cut = taken.length < items.length;
    for (const entry of taken) {
      entries += 1;
      const track = spotifyTrack<RawTrack>(entry);
      const song = toSong(track);
      if (song === null) skipped.push(toSkipped(track, entries));
      else songs.push(song);
    }
    url = page.next ?? null;
  }

  // Without this a bad response would empty the saved copy.
  if (entries === 0 && total !== null && total > 0) {
    throw new UpstreamError('Spotify sent no songs for this playlist. Try again shortly.');
  }

  // `url` is still set only when the cap stopped the reading.
  const complete = !(
    cut ||
    url !== null ||
    (total !== null && entries < total) ||
    (total === null && entries === 0) ||
    (entries > 0 && songs.length === 0) ||
    // Such an entry cannot be told apart from a saved song, so nothing may be
    // deleted on its account.
    skipped.some((entry) => entry.reason === 'unavailable')
  );
  return { songs, skipped, complete, notRead: Math.max(0, (total ?? 0) - entries) };
}
