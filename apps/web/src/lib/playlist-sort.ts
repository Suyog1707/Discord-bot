/** Sort and search options of a playlist's songs. Client-safe: no server imports. */
import { SEARCH_MAX } from '@/lib/song-sort';

export const PLAYLIST_SORTS = ['position', 'title', 'artist', 'newest'] as const;

export type PlaylistSort = (typeof PLAYLIST_SORTS)[number];

export const DEFAULT_PLAYLIST_SORT: PlaylistSort = 'position';

export const PLAYLIST_SORT_OPTIONS: readonly {
  readonly value: PlaylistSort;
  readonly label: string;
}[] = [
  { value: 'position', label: 'Playlist order' },
  { value: 'title', label: 'Title A to Z' },
  { value: 'artist', label: 'Artist A to Z' },
  { value: 'newest', label: 'Recently added' },
];

/** Half of an emoji, or any other lone surrogate, which the database refuses. */
const LONE_SURROGATE = /\p{Cs}/gu;

/** A repeated parameter counts by its first value. */
const first = (value: string | string[] | undefined): string =>
  (Array.isArray(value) ? value[0] : value) ?? '';

/** `?q=&sort=` from a page address. Junk falls back to the defaults. */
export function parsePlaylistQuery(params: {
  readonly q?: string | string[] | undefined;
  readonly sort?: string | string[] | undefined;
}): { q: string; sort: PlaylistSort } {
  const sort = first(params.sort);
  return {
    // The cut may fall inside an emoji; the half it leaves goes too.
    q: first(params.q).trim().slice(0, SEARCH_MAX).replace(LONE_SURROGATE, '').trim(),
    sort: PLAYLIST_SORTS.find((one) => one === sort) ?? DEFAULT_PLAYLIST_SORT,
  };
}
