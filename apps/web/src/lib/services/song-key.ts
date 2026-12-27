import 'server-only';

/**
 * What makes two plays "the same song" on the dashboard.
 *
 * Not `identifier`: it is the provider's id, and one song gets a different one
 * from Spotify, YouTube and SoundCloud. Not the bot's `identityOf` either: it
 * treats all remixes of a song as one, which is fine for autoplay but wrong
 * here, because removing a history entry deletes every play in its group. So
 * only case, spacing and YouTube's auto channel suffix " - Topic" are ignored.
 * The `COLLATE "C"`s make sorting cheap and do not change what is equal.
 */
import { Prisma } from '@discord-music/database';

/** Aliases are spliced into the SQL as they are, so only these literals exist. */
export type SongAlias = 'h' | 'target';

/**
 * Lowercase, whitespace runs collapsed to one space, trimmed. The pattern finds
 * only what has to change (a run, or a lone tab or newline), which is several
 * times faster than replacing every single space with itself. Postgres's `\s`
 * misses the three no-break spaces, so they become plain spaces first.
 */
function normalised(column: Prisma.Sql): Prisma.Sql {
  const spaced = Prisma.sql`translate(lower(${column}), U&'\\00A0\\2007\\202F', '   ')`;
  return Prisma.sql`btrim(regexp_replace(${spaced}, '\\s\\s+|[^\\S ]', ' ', 'g')) COLLATE "C"`;
}

export function songKey(alias: SongAlias): {
  readonly title: Prisma.Sql;
  readonly author: Prisma.Sql;
} {
  return {
    title: normalised(Prisma.raw(`${alias}.title`)),
    author: Prisma.sql`regexp_replace(${normalised(Prisma.raw(`${alias}.author`))}, ' - topic$', '')`,
  };
}

/**
 * The latest play of each song among the rows of `song_history h` that match
 * `where`; `columns` must include id, title, author and "playedAt".
 *
 * In two steps because normalising costs far more than comparing: first the
 * latest play of each exact title and author, then only those rows are
 * normalised and reduced again.
 */
export function latestPerSong(columns: Prisma.Sql, where: Prisma.Sql): Prisma.Sql {
  const key = songKey('h');
  return Prisma.sql`
    SELECT DISTINCT ON (${key.title}, ${key.author}) h.*
    FROM (
      SELECT DISTINCT ON (h.title COLLATE "C", h.author COLLATE "C") ${columns}
      FROM song_history h
      WHERE ${where}
      ORDER BY h.title COLLATE "C", h.author COLLATE "C", h."playedAt" DESC, h.id DESC
    ) h
    ORDER BY ${key.title}, ${key.author}, h."playedAt" DESC, h.id DESC
  `;
}
