import 'server-only';

/**
 * The signed-in listener's own play history.
 *
 * Distinct from `analytics.ts`, which reports on a whole guild and is gated on
 * managing it. This is personal and needs no guild scope: `SongHistory.userId`
 * is the person who requested the track, so a listener sees what they played
 * wherever they played it.
 *
 * Only plays past the halfway mark appear. A play is stored the moment a track
 * ends for any reason, so the raw table is full of things nobody listened to —
 * a track skipped after two seconds, one that died on a failed stream. Those
 * are not history in the sense anyone means it.
 *
 * The filter lives here, in the read, rather than in the bot's write. The
 * discarded rows are load-bearing elsewhere: the taste profile builds its
 * negative signal from exactly them (`taste.ts` selects rows that were skipped
 * with completion below 0.5, to learn what to stop recommending), and the guild
 * analytics skip rate is a ratio over the unfiltered set. Refusing to write
 * them would leave the recommender unable to tell dislike from silence and peg
 * every skip rate at zero.
 *
 * Each song is listed once, with its latest such play; `song-key.ts` says what
 * counts as the same song.
 */
import { Prisma } from '@discord-music/database';
import { NotFoundError, ValidationError, z } from '@discord-music/shared';

import { getDb } from '@/lib/db';
import { coversByUri } from '@/lib/services/covers';
import { latestPerSong, songKey } from '@/lib/services/song-key';

export interface HistoryEntry {
  readonly id: string;
  readonly title: string;
  readonly author: string;
  readonly durationMs: number;
  readonly playedMs: number;
  readonly uri: string | null;
  readonly artworkUrl: string | null;
  readonly source: string;
  readonly playedAt: Date;
  /** Fraction of the track that played, 0–1. Always >= 0.5 for a listed row. */
  readonly completion: number;
}

/**
 * Shape `$queryRaw` returns.
 *
 * The column names are camelCase and must stay double-quoted in the SQL below:
 * Prisma maps the *table* to `song_history` but leaves field names alone, and
 * Postgres folds an unquoted identifier to lowercase — `durationMs` unquoted
 * would be looked up as `durationms` and error.
 */
interface HistoryRow {
  readonly id: string;
  readonly title: string;
  readonly author: string;
  readonly durationMs: number;
  readonly playedMs: number;
  readonly uri: string | null;
  readonly source: string;
  readonly playedAt: Date;
}

/** Rows below this fraction never reach the listener's history. */
const MIN_COMPLETION = 0.5;

/** Hard ceiling on one page, so a long-lived account cannot blow up the view. */
export const HISTORY_PAGE_SIZE = 100;

const DEFAULT_PAGE_SIZE = 50;

/** `?cursor=&limit=` on the list route. */
export const historyPageQuerySchema = z.object({
  cursor: z.string().min(1).max(200).nullish(),
  limit: z.coerce.number().int().min(1).max(HISTORY_PAGE_SIZE).optional(),
});

export interface HistoryPage {
  readonly items: readonly HistoryEntry[];
  /** Send back as `?cursor=` for the next page; `null` at the end of the list. */
  readonly nextCursor: string | null;
  /** Distinct songs in the whole history, not only on this page. */
  readonly total: number;
}

/** The last row of a page. Its values, not its row: that may be gone next time. */
interface HistoryCursor {
  readonly playedAt: Date;
  readonly id: string;
}

export function encodeHistoryCursor({ playedAt, id }: HistoryCursor): string {
  return Buffer.from(`${playedAt.toISOString()}|${id}`).toString('base64url');
}

/** @throws ValidationError for anything `encodeHistoryCursor` did not write. */
export function decodeHistoryCursor(cursor: string): HistoryCursor {
  const match = /^([1-9]\d{3}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z)\|([\w-]+)$/u.exec(
    Buffer.from(cursor, 'base64url').toString(),
  );
  const [, iso = '', id = ''] = match ?? [];
  const playedAt = new Date(iso);
  // The round trip also refuses dates that roll over, such as 30 February.
  if (Number.isNaN(playedAt.getTime()) || playedAt.toISOString() !== iso) {
    throw new ValidationError('Invalid history cursor.');
  }
  return { playedAt, id };
}

/**
 * The listener's songs, each as its latest play of at least
 * {@link MIN_COMPLETION}, as the body of a CTE.
 *
 * Raw SQL because the predicate compares two columns with arithmetic —
 * `"playedMs" >= "durationMs" * 0.5` — which Prisma's query builder cannot
 * express: its field references support column-to-column comparison but no
 * operators, and it cannot group by an expression at all. The index on
 * ("userId", "playedAt") narrows to the listener; the rest is computed.
 *
 * `"durationMs" > 0` is not redundant: livestreams are stored with no duration,
 * and half of an unknown length is not a threshold anything can satisfy.
 */
function latestPlays(userId: string): Prisma.Sql {
  return latestPerSong(
    Prisma.sql`h.id, h.title, h.author, h."durationMs", h."playedMs", h.uri,
               h.source::text AS source, h."playedAt"`,
    Prisma.sql`h."userId" = ${userId}
      AND h."durationMs" > 0
      AND h."playedMs" >= h."durationMs" * ${MIN_COMPLETION}`,
  );
}

/**
 * One page of the history, newest first.
 *
 * Grouping comes before paging, so a song appears on one page only, and the
 * cursor is compared with each song's latest play. A song replayed between two
 * pages moves to the top rather than showing up again further down.
 */
export async function pageHistory(
  userId: string,
  options: {
    readonly cursor?: string | null | undefined;
    readonly limit?: number | undefined;
  } = {},
): Promise<HistoryPage> {
  const take = Math.min(
    Math.max(Math.trunc(options.limit ?? DEFAULT_PAGE_SIZE), 1),
    HISTORY_PAGE_SIZE,
  );
  const cursor = options.cursor == null ? null : decodeHistoryCursor(options.cursor);
  const after =
    cursor === null
      ? Prisma.sql`TRUE`
      : Prisma.sql`("playedAt", id) < (${cursor.playedAt}, ${cursor.id})`;

  // Joined from the count so the total arrives even with a page past the end,
  // as one row of nulls. One row more than asked for says whether more follow.
  const rows = await getDb().$queryRaw<
    readonly (Omit<HistoryRow, 'id'> & { readonly id: string | null; readonly total: number })[]
  >(Prisma.sql`
    WITH songs AS (${latestPlays(userId)})
    SELECT counted.total, page.*
    FROM (SELECT COUNT(*)::int AS total FROM songs) counted
    LEFT JOIN LATERAL (
      SELECT * FROM songs
      WHERE ${after}
      ORDER BY "playedAt" DESC, id DESC
      LIMIT ${take + 1}
    ) page ON TRUE
    ORDER BY page."playedAt" DESC, page.id DESC
  `);

  const found = rows.filter((row): row is HistoryRow & { total: number } => row.id !== null);
  const shown = found.slice(0, take);
  const last = shown.at(-1);
  const covers = await coversByUri(shown.map((row) => row.uri));

  return {
    items: shown.map((row) => ({
      id: row.id,
      title: row.title,
      author: row.author,
      durationMs: row.durationMs,
      playedMs: row.playedMs,
      uri: row.uri,
      artworkUrl: covers(row.uri),
      source: row.source.toLowerCase(),
      playedAt: row.playedAt,
      // Capped at 1: `playedMs` is wall-clock since the track started, so a
      // paused track can report more elapsed time than it has audio.
      completion: Math.min(row.playedMs / row.durationMs, 1),
    })),
    nextCursor: found.length > take && last !== undefined ? encodeHistoryCursor(last) : null,
    total: rows[0]?.total ?? 0,
  };
}

/** The first page as a plain list. */
export async function listHistory(
  userId: string,
  limit: number = HISTORY_PAGE_SIZE,
): Promise<readonly HistoryEntry[]> {
  return (await pageHistory(userId, { limit })).items;
}

/** How many songs the listener's history holds, under the same filter. */
export async function countHistory(userId: string): Promise<number> {
  const rows = await getDb().$queryRaw<readonly { count: number }[]>(Prisma.sql`
    WITH songs AS (${latestPlays(userId)})
    SELECT COUNT(*)::int AS count FROM songs
  `);
  return rows[0]?.count ?? 0;
}

/**
 * Remove a song from the history: every play of it by this listener, including
 * those under the halfway mark that the list never showed. Removing only the
 * listed play would bring an older one straight back.
 *
 * The `userId` filters are the authorization: a row belonging to someone else
 * matches nothing and raises the same not-found as an id that never existed, so
 * this cannot be used to probe for other people's history.
 */
export async function removeHistoryEntry(userId: string, historyId: string): Promise<void> {
  const played = songKey('h');
  const named = songKey('target');
  // Exact spellings are collected first so each is normalised once, not per play.
  const count = await getDb().$executeRaw(Prisma.sql`
    DELETE FROM song_history doomed
    USING (
      SELECT h.title, h.author
      FROM (SELECT DISTINCT title, author FROM song_history WHERE "userId" = ${userId}) h
      JOIN song_history target
        ON target.id = ${historyId}
       AND target."userId" = ${userId}
       AND ${played.title} = ${named.title}
       AND ${played.author} = ${named.author}
    ) same
    WHERE doomed."userId" = ${userId}
      AND doomed.title = same.title
      AND doomed.author = same.author
  `);
  if (count === 0) throw new NotFoundError('History entry not found.');
}

/**
 * Delete the listener's whole history.
 *
 * Everything of theirs goes, including the sub-50% rows the read filter hides.
 * Clearing history has to mean the data is gone — leaving behind rows the
 * listener was never shown, still feeding the taste profile, would make this
 * button a lie.
 *
 * @returns How many rows were removed.
 */
export async function clearHistory(userId: string): Promise<number> {
  const { count } = await getDb().songHistory.deleteMany({ where: { userId } });
  return count;
}
