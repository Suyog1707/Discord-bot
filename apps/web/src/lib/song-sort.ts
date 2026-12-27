/** Sort and search options shared by the song lists. Client-safe: no server imports. */
export const SONG_SORTS = ['newest', 'oldest', 'title', 'artist'] as const;

export type SongSort = (typeof SONG_SORTS)[number];

export const DEFAULT_SORT: SongSort = 'newest';

/** Longest search text the lists accept. */
export const SEARCH_MAX = 200;

export const SONG_SORT_OPTIONS: readonly { readonly value: SongSort; readonly label: string }[] = [
  { value: 'newest', label: 'Newest first' },
  { value: 'oldest', label: 'Oldest first' },
  { value: 'title', label: 'Title A to Z' },
  { value: 'artist', label: 'Artist A to Z' },
];

/** Half of an emoji, or any other lone surrogate, which the database refuses. */
const LONE_SURROGATE = /\p{Cs}/gu;

/** A repeated parameter counts by its first value. */
const first = (value: string | string[] | undefined): string =>
  (Array.isArray(value) ? value[0] : value) ?? '';

/**
 * `?q=&sort=` from a page address. Junk falls back to the defaults instead of
 * failing, because anybody can type anything into an address.
 */
export function parseSongQuery(params: {
  readonly q?: string | string[] | undefined;
  readonly sort?: string | string[] | undefined;
}): { q: string; sort: SongSort } {
  const sort = first(params.sort);
  return {
    // The cut may fall inside an emoji; the half it leaves goes too.
    q: first(params.q).trim().slice(0, SEARCH_MAX).replace(LONE_SURROGATE, '').trim(),
    sort: SONG_SORTS.find((one) => one === sort) ?? DEFAULT_SORT,
  };
}
