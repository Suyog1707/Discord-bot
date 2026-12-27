import 'server-only';

/**
 * One page of a song list: the one pager behind history, favorites and
 * dislikes, with search, four sort orders and a keyset cursor.
 *
 * The cursor holds the last row's sort values, not its row, which may be gone
 * by the next request.
 */
import { Prisma } from '@discord-music/database';
import { ValidationError, z } from '@discord-music/shared';

import { getDb } from '@/lib/db';
import { DEFAULT_SORT, SEARCH_MAX, SONG_SORTS, type SongSort } from '@/lib/song-sort';

export const SONG_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 50;
const SEARCH_WORDS_MAX = 8;
/** How much of a title or artist takes part in sorting, which bounds the cursor. */
const SORT_KEY_CHARS = 200;
/** Room for two full sort keys of any script, base64 encoded. */
export const SONG_CURSOR_MAX = 4000;

/** `?cursor=&limit=&q=&sort=` on the list routes and data operations. */
export const songPageQuerySchema = z.object({
  cursor: z.string().min(1).max(SONG_CURSOR_MAX).nullish(),
  limit: z.coerce.number().int().min(1).max(SONG_PAGE_SIZE).optional(),
  q: z.string().max(SEARCH_MAX).optional(),
  sort: z.enum(SONG_SORTS).optional(),
});

export interface SongPageQuery {
  readonly cursor?: string | null | undefined;
  readonly limit?: number | undefined;
  readonly q?: string | undefined;
  readonly sort?: SongSort | undefined;
}

/** The query from a route's address. An empty parameter means an absent one. */
export function readSongPageQuery(params: URLSearchParams): z.infer<typeof songPageQuerySchema> {
  const given = ['cursor', 'limit', 'q', 'sort'].flatMap((name) => {
    const value = params.get(name);
    return value === null || value === '' ? [] : [[name, value] as const];
  });
  const parsed = songPageQuerySchema.safeParse(Object.fromEntries(given));
  if (!parsed.success) throw new ValidationError('Invalid list query.');
  return parsed.data;
}

/** Whether Postgres can hold this text: no NUL and no half of an emoji. */
export const isStorable = (text: string): boolean => !text.includes('\0') && !/\p{Cs}/u.test(text);

/** The query with every default filled in: equal results, equal values. */
export function normaliseSongQuery(query: SongPageQuery) {
  return {
    // Postgres takes no NUL or lone surrogate, so they only separate words.
    words: (query.q ?? '')
      .replaceAll('\0', ' ')
      .replace(/\p{Cs}/gu, ' ')
      .split(/\s+/u)
      .filter((word) => word !== '')
      .slice(0, SEARCH_WORDS_MAX),
    sort: query.sort ?? DEFAULT_SORT,
    cursor: query.cursor ?? null,
    take: Math.min(Math.max(Math.trunc(query.limit ?? DEFAULT_PAGE_SIZE), 1), SONG_PAGE_SIZE),
  };
}

export type SongCursor =
  | { readonly sort: 'newest' | 'oldest'; readonly at: Date; readonly id: string }
  | {
      readonly sort: 'title' | 'artist';
      /** The lowercased title and artist, in the order they are sorted by. */
      readonly keys: readonly [string, string];
      readonly id: string;
    };

export function encodeSongCursor(cursor: SongCursor): string {
  const values = 'at' in cursor ? [cursor.at.toISOString()] : cursor.keys;
  return Buffer.from(JSON.stringify([cursor.sort, ...values, cursor.id])).toString('base64url');
}

const cursorId = z.string().regex(/^[\w-]+$/u);
const cursorKey = z.string().refine(isStorable);
const cursorShape = z.union([
  z.tuple([z.enum(['newest', 'oldest']), z.string(), cursorId]),
  z.tuple([z.enum(['title', 'artist']), cursorKey, cursorKey, cursorId]),
]);

/** @throws ValidationError for junk, or a cursor made under another sort. */
export function decodeSongCursor(cursor: string, sort: SongSort): SongCursor {
  const invalid = new ValidationError('Invalid list cursor.');
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(cursor, 'base64url').toString());
  } catch {
    throw invalid;
  }
  const parsed = cursorShape.safeParse(json);
  if (!parsed.success || parsed.data[0] !== sort) throw invalid;

  const [kind, first, second, third] = parsed.data;
  if (kind === 'title' || kind === 'artist') {
    return { sort: kind, keys: [first, second], id: third };
  }
  const at = new Date(first);
  // The round trip also refuses dates that roll over, such as 30 February.
  if (!/^[1-9]\d{3}-/u.test(first) || Number.isNaN(at.getTime()) || at.toISOString() !== first) {
    throw invalid;
  }
  return { sort: kind, at, id: second };
}

export interface SongRow {
  readonly id: string;
  readonly title: string;
  readonly author: string;
  readonly at: Date;
}

export interface SongRows<TRow> {
  readonly rows: readonly TRow[];
  /** Send back as `?cursor=` for the next page; `null` at the end of the list. */
  readonly nextCursor: string | null;
  /** Rows matching the search, not only those on this page. */
  readonly total: number;
}

const sortKey = (column: 'title' | 'author') =>
  Prisma.sql`left(lower(${Prisma.raw(column)}), ${Prisma.raw(String(SORT_KEY_CHARS))})`;

/** Where each sort starts after the cursor, and the order that must agree. */
function ordering(sort: SongSort, cursor: SongCursor | null) {
  if (sort === 'newest' || sort === 'oldest') {
    const newest = sort === 'newest';
    const direction = Prisma.raw(newest ? 'DESC' : 'ASC');
    const compare = Prisma.raw(newest ? '<' : '>');
    return {
      keys: Prisma.sql`NULL::text AS sort1, NULL::text AS sort2`,
      after:
        cursor !== null && 'at' in cursor
          ? Prisma.sql`("at", id) ${compare} (${cursor.at}, ${cursor.id})`
          : Prisma.sql`TRUE`,
      inner: Prisma.sql`"at" ${direction}, id ${direction}`,
      outer: Prisma.sql`page."at" ${direction}, page.id ${direction}`,
    };
  }
  const [first, second] =
    sort === 'title'
      ? [sortKey('title'), sortKey('author')]
      : [sortKey('author'), sortKey('title')];
  return {
    keys: Prisma.sql`${first} AS sort1, ${second} AS sort2`,
    after:
      cursor !== null && 'keys' in cursor
        ? Prisma.sql`(${first}, ${second}, id) > (${cursor.keys[0]}, ${cursor.keys[1]}, ${cursor.id})`
        : Prisma.sql`TRUE`,
    inner: Prisma.sql`sort1, sort2, id`,
    outer: Prisma.sql`page.sort1, page.sort2, page.id`,
  };
}

/**
 * A page of the rows `source` selects. `source` must give columns `id`,
 * `title`, `author` and `"at"`, and limit itself to the caller's own rows.
 */
export async function songPage<TRow extends SongRow>(
  source: Prisma.Sql,
  query: SongPageQuery,
): Promise<SongRows<TRow>> {
  const { words, sort, cursor, take } = normaliseSongQuery(query);
  const { keys, after, inner, outer } = ordering(
    sort,
    cursor === null ? null : decodeSongCursor(cursor, sort),
  );
  // `strpos`, not LIKE, so `%` and `_` are ordinary characters.
  const matches =
    words.length === 0
      ? Prisma.sql`TRUE`
      : Prisma.join(
          words.map(
            (word) => Prisma.sql`(strpos(lower(title), lower(${word})) > 0
              OR strpos(lower(author), lower(${word})) > 0)`,
          ),
          ' AND ',
        );

  type Found = TRow & { total: number; sort1: string | null; sort2: string | null };
  // Joined from the count so the total arrives even with an empty page, as one
  // row of nulls. One row more than asked for says whether more follow.
  const result = await getDb().$queryRaw<readonly Found[]>(Prisma.sql`
    WITH songs AS (${source}),
         found AS (SELECT * FROM songs WHERE ${matches})
    SELECT counted.total, page.*
    FROM (SELECT COUNT(*)::int AS total FROM found) counted
    LEFT JOIN LATERAL (
      SELECT *, ${keys} FROM found
      WHERE ${after}
      ORDER BY ${inner}
      LIMIT ${take + 1}
    ) page ON TRUE
    ORDER BY ${outer}
  `);

  const found = result.filter((row) => (row.id as string | null) !== null);
  const rows = found.slice(0, take);
  const last = rows.at(-1);
  let nextCursor: string | null = null;
  if (found.length > take && last !== undefined) {
    nextCursor = encodeSongCursor(
      sort === 'newest' || sort === 'oldest'
        ? { sort, at: last.at, id: last.id }
        : { sort, keys: [last.sort1 ?? '', last.sort2 ?? ''], id: last.id },
    );
  }
  return { rows, nextCursor, total: result[0]?.total ?? 0 };
}
