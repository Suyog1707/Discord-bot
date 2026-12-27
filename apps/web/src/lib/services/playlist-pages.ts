import 'server-only';

/**
 * What the playlists pages read.
 *
 * A playlist holds at most 500 songs, so its owner's whole playlist is loaded
 * once in slim form, cached, and searched, sorted and paged here in memory.
 */
import { NotFoundError, userErrorMessage, ValidationError, z } from '@discord-music/shared';

import { getDb } from '@/lib/db';
import { DEFAULT_PLAYLIST_SORT, PLAYLIST_SORTS, type PlaylistSort } from '@/lib/playlist-sort';
import {
  playlistRows,
  SYNC_WAIT_MS,
  type PlaylistCard,
  type PlaylistSyncInfo,
} from '@/lib/services/playlists';
import {
  findSpotifyLink,
  syncInfo,
  toImportable,
  waitForSpotifyPlaylists,
  withSync,
  type ImportableItem,
} from '@/lib/services/spotify';
import { cachedForUser } from '@/lib/services/user-cache';
import { SEARCH_MAX } from '@/lib/song-sort';

/** How long the playlists page waits for Spotify before showing without it. */
export const SPOTIFY_PAGE_WAIT_MS = 1_500;
const PAGE_SIZE_MAX = 100;
const DEFAULT_PAGE_SIZE = 50;
const SEARCH_WORDS_MAX = 8;
const COVERS = 4;
const CURSOR_MAX = 500;

/* ---------------------------------------------------------- playlists page */

export type SpotifyImports =
  /** Only what is not imported yet. */
  | { readonly status: 'ready'; readonly items: readonly ImportableItem[] }
  /** Spotify has not answered; the browser asks `GET /api/spotify/playlists`. */
  | { readonly status: 'slow' }
  | { readonly status: 'failed'; readonly message: string };

export interface PlaylistsPage {
  readonly playlists: readonly PlaylistCard[];
  readonly spotify: {
    readonly linked: boolean;
    readonly displayName: string | null;
    /** Null when not linked. */
    readonly imports: SpotifyImports | null;
  };
}

async function spotifyForPage(userId: string) {
  const account = await findSpotifyLink(userId);
  const list =
    account === null
      ? null
      : await waitForSpotifyPlaylists(userId, account.spotifyId, SPOTIFY_PAGE_WAIT_MS);
  return { account, list };
}

export async function getPlaylistsPage(userId: string): Promise<PlaylistsPage> {
  const [rows, { account, list }] = await Promise.all([
    playlistRows(userId),
    spotifyForPage(userId),
  ]);
  let imports: SpotifyImports | null = null;
  if (account !== null && list !== null) {
    if (list.status === 'ready') {
      imports = {
        status: 'ready',
        items: toImportable(list.playlists, rows, account.spotifyId).filter(
          (item) => item.importedPlaylistId === null,
        ),
      };
    } else if (list.status === 'failed') {
      imports = { status: 'failed', message: userErrorMessage(list.error) };
    } else {
      imports = { status: 'slow' };
    }
  }
  return {
    playlists: rows.map((row) => ({ ...row, sync: syncInfo(row, account, list) })),
    spotify: { linked: account !== null, displayName: account?.displayName ?? null, imports },
  };
}

/* ------------------------------------------------------------ one playlist */

/** `?cursor=&limit=&q=&sort=` on the tracks route and data operation. */
export const playlistPageQuerySchema = z.object({
  cursor: z.string().min(1).max(CURSOR_MAX).nullish(),
  limit: z.coerce.number().int().min(1).max(PAGE_SIZE_MAX).optional(),
  q: z.string().max(SEARCH_MAX).optional(),
  sort: z.enum(PLAYLIST_SORTS).optional(),
});

export interface PlaylistPageQuery {
  readonly cursor?: string | null | undefined;
  readonly limit?: number | undefined;
  readonly q?: string | undefined;
  readonly sort?: PlaylistSort | undefined;
}

/** The query from a route's address. An empty parameter means an absent one. */
export function readPlaylistPageQuery(params: URLSearchParams): PlaylistPageQuery {
  const given = ['cursor', 'limit', 'q', 'sort'].flatMap((name) => {
    const value = params.get(name);
    return value === null || value === '' ? [] : [[name, value] as const];
  });
  const parsed = playlistPageQuerySchema.safeParse(Object.fromEntries(given));
  if (!parsed.success) throw new ValidationError('Invalid list query.');
  return parsed.data;
}

export interface PlaylistTrackView {
  readonly id: string;
  readonly title: string;
  readonly author: string;
  readonly durationMs: number;
  readonly uri: string | null;
  readonly artworkUrl: string | null;
  readonly fromSpotify: boolean;
}

export interface PlaylistTrackPage {
  readonly items: readonly PlaylistTrackView[];
  /** Send back as `?cursor=` for the next page; `null` at the end of the list. */
  readonly nextCursor: string | null;
  /** Songs matching the search, not only those on this page. */
  readonly total: number;
}

export interface PlaylistPage {
  readonly playlist: {
    readonly id: string;
    readonly name: string;
    readonly description: string | null;
    readonly visibility: PlaylistCard['visibility'];
    readonly folder: string | null;
    readonly spotifyId: string | null;
    readonly trackCount: number;
    readonly totalMs: number;
    readonly covers: PlaylistCard['tracks'];
    readonly sync: PlaylistSyncInfo | null;
  };
  readonly tracks: PlaylistTrackPage;
}

/** The owner's playlist with its songs in order. */
function loadPlaylist(userId: string, playlistId: string) {
  return cachedForUser(userId, JSON.stringify(['playlist', playlistId]), async () => {
    const playlist = await getDb().playlist.findFirst({
      where: { id: playlistId, ownerId: userId },
      select: {
        id: true,
        name: true,
        description: true,
        visibility: true,
        folder: true,
        spotifyId: true,
        syncedAt: true,
        tracks: {
          orderBy: { position: 'asc' },
          select: {
            id: true,
            title: true,
            author: true,
            durationMs: true,
            uri: true,
            artworkUrl: true,
            fromSpotify: true,
            createdAt: true,
          },
        },
      },
    });
    if (playlist === null) throw new NotFoundError('Playlist not found.');
    return playlist;
  });
}

type Track = Awaited<ReturnType<typeof loadPlaylist>>['tracks'][number];

const collator = new Intl.Collator('en', { sensitivity: 'base' });

// The sort is stable and starts from position order, which settles every tie.
const COMPARE: Record<Exclude<PlaylistSort, 'position'>, (a: Track, b: Track) => number> = {
  title: (a, b) => collator.compare(a.title, b.title) || collator.compare(a.author, b.author),
  artist: (a, b) => collator.compare(a.author, b.author) || collator.compare(a.title, b.title),
  newest: (a, b) => b.createdAt.getTime() - a.createdAt.getTime(),
};

/** The sort, the playlist's last sync (ms, or 0) and the last song of a page. */
const cursorShape = z.tuple([z.enum(PLAYLIST_SORTS), z.number().int().min(0), z.string().min(1)]);

/** @throws ValidationError for junk, or a cursor made under another sort. */
function readCursor(cursor: string, sort: PlaylistSort) {
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(cursor, 'base64url').toString());
  } catch {
    json = undefined;
  }
  const parsed = cursorShape.safeParse(json);
  if (!parsed.success || parsed.data[0] !== sort) {
    throw new ValidationError('Invalid list cursor.');
  }
  const [, syncedAt, id] = parsed.data;
  return { syncedAt, id };
}

function pageOf(
  { tracks, syncedAt }: { readonly tracks: readonly Track[]; readonly syncedAt: Date | null },
  query: PlaylistPageQuery,
): PlaylistTrackPage {
  const synced = syncedAt?.getTime() ?? 0;
  const sort = query.sort ?? DEFAULT_PLAYLIST_SORT;
  const take = Math.min(Math.max(Math.trunc(query.limit ?? DEFAULT_PAGE_SIZE), 1), PAGE_SIZE_MAX);
  const words = (query.q ?? '')
    .toLowerCase()
    .split(/\s+/u)
    .filter((word) => word !== '')
    .slice(0, SEARCH_WORDS_MAX);
  // A copy, so sorting never reorders the cached songs.
  const view = tracks.filter((track) => {
    const title = track.title.toLowerCase();
    const author = track.author.toLowerCase();
    return words.every((word) => title.includes(word) || author.includes(word));
  });
  if (sort !== 'position') view.sort(COMPARE[sort]);

  let start = 0;
  if (query.cursor !== undefined && query.cursor !== null) {
    const cursor = readCursor(query.cursor, sort);
    // After a sync, or without that song, its place says nothing about what was
    // seen. Start over: the browser drops repeats but would never notice a gap.
    if (cursor.syncedAt === synced) {
      start = view.findIndex((track) => track.id === cursor.id) + 1;
    }
  }
  const rows = view.slice(start, start + take);
  const last = rows.at(-1);
  return {
    items: rows.map((row) => ({
      id: row.id,
      title: row.title,
      author: row.author,
      durationMs: row.durationMs,
      uri: row.uri,
      artworkUrl: row.artworkUrl,
      fromSpotify: row.fromSpotify,
    })),
    nextCursor:
      last !== undefined && start + rows.length < view.length
        ? Buffer.from(JSON.stringify([sort, synced, last.id])).toString('base64url')
        : null,
    total: view.length,
  };
}

export async function pagePlaylistTracks(
  userId: string,
  playlistId: string,
  query: PlaylistPageQuery = {},
): Promise<PlaylistTrackPage> {
  return pageOf(await loadPlaylist(userId, playlistId), query);
}

export async function getPlaylistPage(
  userId: string,
  playlistId: string,
  query: PlaylistPageQuery = {},
): Promise<PlaylistPage> {
  const { tracks, syncedAt, ...playlist } = await loadPlaylist(userId, playlistId);
  const page = pageOf({ tracks, syncedAt }, query);
  const [synced] = await withSync(
    userId,
    [{ spotifyId: playlist.spotifyId, syncedAt }],
    SYNC_WAIT_MS,
  );
  return {
    playlist: {
      ...playlist,
      trackCount: tracks.length,
      totalMs: tracks.reduce((sum, track) => sum + track.durationMs, 0),
      covers: tracks.slice(0, COVERS).map(({ artworkUrl, uri }) => ({ artworkUrl, uri })),
      sync: synced?.sync ?? null,
    },
    tracks: page,
  };
}
