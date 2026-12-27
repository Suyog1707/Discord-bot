/** Search, sort and folders of the playlists page. Client-safe: no server imports. */
import { SEARCH_MAX } from '@/lib/song-sort';

export const LIBRARY_SORTS = ['updated', 'name', 'tracks'] as const;

export type LibrarySort = (typeof LIBRARY_SORTS)[number];

export const DEFAULT_LIBRARY_SORT: LibrarySort = 'updated';

export const LIBRARY_SORT_OPTIONS: readonly {
  readonly value: LibrarySort;
  readonly label: string;
}[] = [
  { value: 'updated', label: 'Recently updated' },
  { value: 'name', label: 'Name' },
  { value: 'tracks', label: 'Song count' },
];

export interface LibraryQuery {
  readonly q: string;
  readonly sort: LibrarySort;
}

interface Listed {
  readonly name: string;
  readonly description: string | null;
  readonly folder: string | null;
  readonly trackCount: number;
  readonly updatedAt: Date | string;
}

/** Half of an emoji, or any other lone surrogate, which the database refuses. */
const LONE_SURROGATE = /\p{Cs}/gu;

/** A repeated parameter counts by its first value. */
const first = (value: string | string[] | undefined): string =>
  (Array.isArray(value) ? value[0] : value) ?? '';

/** `?q=&sort=` from the address. Junk falls back to the defaults. */
export function parseLibraryQuery(params: {
  readonly q?: string | string[] | undefined;
  readonly sort?: string | string[] | undefined;
}): LibraryQuery {
  const sort = first(params.sort);
  return {
    // The cut may fall inside an emoji; the half it leaves goes too.
    q: first(params.q).trim().slice(0, SEARCH_MAX).replace(LONE_SURROGATE, '').trim(),
    sort: LIBRARY_SORTS.find((one) => one === sort) ?? DEFAULT_LIBRARY_SORT,
  };
}

/** The address for a query, with the defaults left out. */
export function libraryUrl(path: string, { q, sort }: LibraryQuery): string {
  const search = new URLSearchParams();
  if (q !== '') search.set('q', q);
  if (sort !== DEFAULT_LIBRARY_SORT) search.set('sort', sort);
  const text = search.toString();
  return text === '' ? path : `${path}?${text}`;
}

const time = (value: Date | string) => new Date(value).getTime();

/** The matching playlists, searched by name, description and folder, then sorted. */
export function findPlaylists<T extends Listed>(
  playlists: readonly T[],
  { q, sort }: LibraryQuery,
): T[] {
  const needle = q.trim().toLowerCase();
  return playlists
    .filter((playlist) =>
      [playlist.name, playlist.description, playlist.folder].some((text) =>
        (text ?? '').toLowerCase().includes(needle),
      ),
    )
    .sort((a, b) =>
      sort === 'name'
        ? a.name.localeCompare(b.name)
        : sort === 'tracks'
          ? b.trackCount - a.trackCount
          : time(b.updatedAt) - time(a.updatedAt),
    );
}

/** Folders in name order, after the playlists that have none. */
export function groupByFolder<T extends Listed>(
  playlists: readonly T[],
): { folder: string | null; playlists: T[] }[] {
  return [...new Set(playlists.map((playlist) => playlist.folder))]
    .sort((a, b) => (a === null ? -1 : b === null ? 1 : a.localeCompare(b)))
    .map((folder) => ({
      folder,
      playlists: playlists.filter((playlist) => playlist.folder === folder),
    }));
}
