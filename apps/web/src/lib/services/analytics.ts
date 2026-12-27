import 'server-only';

/**
 * Listening analytics over SongHistory (docs/FEATURES.md: Analytics).
 * All guild queries are authorized via `requireManagedGuild`; the server list
 * is limited to what `listServers` says the user manages.
 */
import { Prisma } from '@discord-music/database';
import { ForbiddenError, NotFoundError, z } from '@discord-music/shared';

import { requireManagedGuild } from '@/lib/authz';
import { getDb } from '@/lib/db';
import { getLogger } from '@/lib/logger';
import { getReadyRedis } from '@/lib/redis';
import { coversByUri } from '@/lib/services/covers';
import { listServers, type ServerListEntry } from '@/lib/services/guilds';
import { latestPerSong } from '@/lib/services/song-key';
import { redisWithin } from '@/lib/services/undo';
import { cachedForUser } from '@/lib/services/user-cache';

export interface TopTrack {
  readonly identifier: string;
  readonly title: string;
  readonly author: string;
  readonly plays: number;
  readonly artworkUrl: string | null;
}

export interface RecentPlay {
  readonly id: string;
  readonly title: string;
  readonly author: string;
  readonly uri: string | null;
  readonly artworkUrl: string | null;
  readonly source: string;
  readonly skipped: boolean;
  readonly playedAt: Date;
}

export interface DailyPlays {
  /** UTC calendar date, `YYYY-MM-DD`. */
  readonly date: string;
  readonly plays: number;
}

export interface GuildAnalytics {
  readonly days: AnalyticsDays;
  readonly totalPlays: number;
  readonly uniqueTracks: number;
  readonly skipRate: number;
  readonly topTracks: readonly TopTrack[];
  /** Each song once, as its latest play in the window. */
  readonly recentPlays: readonly RecentPlay[];
  /** Time heard, each play counted for at most its track's length. */
  readonly listeningMs: number;
  /**
   * Oldest first, every date the window touches, so the plays add up to
   * `totalPlays`. The window runs back from now, which makes the first and the
   * last date partial days.
   */
  readonly daily: readonly DailyPlays[];
}

export const analyticsDaysSchema = z.union([z.literal(7), z.literal(30), z.literal(90)]);

export type AnalyticsDays = z.infer<typeof analyticsDaysSchema>;

/** `?days=` on the analytics route. */
export const analyticsDaysQuerySchema = z
  .enum(['7', '30', '90'])
  .transform(Number)
  .pipe(analyticsDaysSchema);

export interface AnalyticsServer extends ServerListEntry {
  /** Plays in the last 30 days; 0 where the bot is absent. */
  readonly plays30d: number;
  readonly lastViewed: boolean;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const RECENT_LIMIT = 25;

const LAST_VIEWED_TTL_SECONDS = 90 * 24 * 60 * 60;

const lastViewedKey = (userId: string) => `analytics:last-viewed:${userId}`;

function warnLastViewed(error: unknown): void {
  try {
    getLogger('analytics').warn({ err: error }, 'Last viewed server unavailable');
  } catch {
    // Logging must not be the thing that breaks the request.
  }
}

/** Not awaited by the caller: a slow Redis must not hold up the page. */
async function rememberLastViewed(userId: string, discordGuildId: string): Promise<void> {
  try {
    const redis = await getReadyRedis();
    await redis?.set(lastViewedKey(userId), discordGuildId, 'EX', LAST_VIEWED_TTL_SECONDS);
  } catch (error) {
    warnLastViewed(error);
  }
}

/** The server list goes without this answer when Redis is slow or down. */
async function readLastViewed(userId: string): Promise<string | null> {
  try {
    return (await redisWithin((redis) => redis.get(lastViewedKey(userId)))) ?? null;
  } catch (error) {
    warnLastViewed(error);
    return null;
  }
}

function playsPerServer(
  discordIds: readonly string[],
): Promise<readonly { discordId: string; plays: number }[]> {
  const since = new Date(Date.now() - 30 * DAY_MS);
  return getDb().$queryRaw(Prisma.sql`
    SELECT g."discordId", COUNT(*)::int AS plays
    FROM guilds g
    JOIN song_history h ON h."guildId" = g.id AND h."playedAt" >= ${since}
    WHERE g."discordId" IN (${Prisma.join([...discordIds])})
    GROUP BY g."discordId"
  `);
}

/** The manageable servers, in `listServers` order, with what analytics shows of each. */
export async function listAnalyticsServers(userId: string): Promise<readonly AnalyticsServer[]> {
  const servers = await listServers(userId);
  const present = servers.filter((server) => server.botPresent).map((server) => server.discordId);
  if (present.length === 0) {
    return servers.map((server) => ({ ...server, plays30d: 0, lastViewed: false }));
  }

  const [rows, lastViewed] = await Promise.all([
    cachedForUser(userId, JSON.stringify(['plays', present]), () => playsPerServer(present)),
    readLastViewed(userId),
  ]);
  const playsOf = new Map(rows.map((row) => [row.discordId, row.plays]));

  return servers.map((server) => ({
    ...server,
    plays30d: playsOf.get(server.discordId) ?? 0,
    lastViewed: server.botPresent && server.discordId === lastViewed,
  }));
}

/** Each song's latest play in the window, newest first. */
/** The latest songs, each with the number of different songs in the window. */
function recentSongs(
  guildId: string,
  since: Date,
  until: Date,
): Promise<readonly (Omit<RecentPlay, 'artworkUrl'> & { readonly songs: number })[]> {
  const latest = latestPerSong(
    Prisma.sql`h.id, h.title, h.author, h.uri, h.source::text AS source, h.skipped, h."playedAt"`,
    Prisma.sql`h."guildId" = ${guildId} AND h."playedAt" BETWEEN ${since} AND ${until}`,
  );
  return getDb().$queryRaw(Prisma.sql`
    SELECT *, COUNT(*) OVER ()::int AS songs FROM (${latest}) latest
    ORDER BY "playedAt" DESC, id DESC
    LIMIT ${RECENT_LIMIT}
  `);
}

/** Plays and time heard per UTC date; dates without a play are missing. */
function playsByDate(
  guildId: string,
  since: Date,
  until: Date,
): Promise<readonly (DailyPlays & { readonly ms: number })[]> {
  // `AT TIME ZONE 'UTC'` keeps the dates independent of the session time zone.
  // `playedMs` is wall-clock, so a paused track can exceed its length.
  return getDb().$queryRaw(Prisma.sql`
    SELECT to_char("playedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS date,
           COUNT(*)::int AS plays,
           SUM(CASE WHEN "durationMs" > 0 THEN LEAST("playedMs", "durationMs")
                    ELSE "playedMs" END)::float8 AS ms
    FROM song_history
    WHERE "guildId" = ${guildId} AND "playedAt" BETWEEN ${since} AND ${until}
    GROUP BY 1
  `);
}

/** Every UTC date from `since` to `until`, with zero where nothing played. */
function fillDates(rows: readonly DailyPlays[], since: Date, until: Date): DailyPlays[] {
  const playsOn = new Map(rows.map((row) => [row.date, row.plays]));
  const dates: DailyPlays[] = [];
  for (let time = since.getTime() - (since.getTime() % DAY_MS); time <= +until; time += DAY_MS) {
    const date = new Date(time).toISOString().slice(0, 10);
    dates.push({ date, plays: playsOn.get(date) ?? 0 });
  }
  return dates;
}

/** Grouping drops the link, which is what a cover is found by. */
async function topTracks(where: Prisma.SongHistoryWhereInput) {
  const db = getDb();
  const grouped = await db.songHistory.groupBy({
    by: ['identifier', 'title', 'author'],
    where,
    _count: { identifier: true },
    orderBy: { _count: { identifier: 'desc' } },
    take: 10,
  });
  const links = await db.songHistory.findMany({
    where: { ...where, identifier: { in: grouped.map((row) => row.identifier) } },
    distinct: ['identifier'],
    select: { identifier: true, uri: true },
  });
  return { grouped, uriOf: new Map(links.map((row) => [row.identifier, row.uri])) };
}

async function loadGuildAnalytics(guildId: string, days: AnalyticsDays): Promise<GuildAnalytics> {
  const db = getDb();
  const until = new Date();
  const since = new Date(until.getTime() - days * DAY_MS);
  const where = { guildId, playedAt: { gte: since, lte: until } };

  const [totalPlays, skippedPlays, { grouped, uriOf }, recent, byDate] = await Promise.all([
    db.songHistory.count({ where }),
    db.songHistory.count({ where: { ...where, skipped: true } }),
    topTracks(where),
    recentSongs(guildId, since, until),
    playsByDate(guildId, since, until),
  ]);
  const covers = await coversByUri([...uriOf.values(), ...recent.map((row) => row.uri)]);

  return {
    days,
    totalPlays,
    uniqueTracks: recent[0]?.songs ?? 0,
    skipRate: totalPlays === 0 ? 0 : skippedPlays / totalPlays,
    topTracks: grouped.map((row) => ({
      identifier: row.identifier,
      title: row.title,
      author: row.author,
      plays: row._count.identifier,
      artworkUrl: covers(uriOf.get(row.identifier) ?? null),
    })),
    recentPlays: recent.map(({ songs: _, ...row }) => ({
      ...row,
      source: row.source.toLowerCase(),
      artworkUrl: covers(row.uri),
    })),
    listeningMs: byDate.reduce((sum, row) => sum + row.ms, 0),
    daily: fillDates(byDate, since, until),
  };
}

export async function getGuildAnalytics(
  userId: string,
  discordGuildId: string,
  days: AnalyticsDays = 30,
): Promise<GuildAnalytics> {
  // Outside the cache: permission is checked on every call.
  const { guild } = await requireManagedGuild(userId, discordGuildId);
  void rememberLastViewed(userId, discordGuildId);

  return cachedForUser(userId, JSON.stringify(['analytics', guild.id, days]), () =>
    loadGuildAnalytics(guild.id, days),
  );
}

export interface AnalyticsPage {
  /** Only the servers the bot is in. */
  readonly servers: readonly AnalyticsServer[];
  readonly selectedId: string | null;
  readonly days: AnalyticsDays;
  /** `null` with no server to show, or one that can no longer be managed. */
  readonly analytics: GuildAnalytics | null;
}

/** Not the user's to see: the two ways `requireManagedGuild` refuses. */
function unlessUnmanageable(error: unknown): null {
  if (error instanceof ForbiddenError || error instanceof NotFoundError) return null;
  throw error;
}

/**
 * The analytics page in one call: the server list, which server is chosen and
 * its figures. `guild` comes from the page address and is not trusted.
 */
export async function getAnalyticsPage(
  userId: string,
  options: {
    readonly guild?: string | undefined;
    readonly days?: AnalyticsDays | undefined;
  } = {},
): Promise<AnalyticsPage> {
  const { guild, days = 30 } = options;
  const listed = listAnalyticsServers(userId);
  // Asked for alongside the list, so the usual case waits for one of them only.
  const requested =
    guild === undefined || guild === ''
      ? null
      : getGuildAnalytics(userId, guild, days).catch(unlessUnmanageable);
  // Handled where it is awaited; the list may fail first and leave it behind.
  requested?.catch(() => undefined);

  const servers = (await listed).filter((server) => server.botPresent);
  let refused: string | undefined;
  if (requested !== null) {
    const analytics = await requested;
    if (analytics === null) refused = guild;
    else if (servers.some((server) => server.discordId === guild)) {
      return { servers, selectedId: guild ?? null, days, analytics };
    }
  }

  const choices = servers.filter((server) => server.discordId !== refused);
  // The sort is stable, so with no plays anywhere the first server wins.
  const selected =
    choices.find((server) => server.lastViewed) ??
    [...choices].sort((a, b) => b.plays30d - a.plays30d)[0];
  const analytics =
    selected === undefined
      ? null
      : await getGuildAnalytics(userId, selected.discordId, days).catch(unlessUnmanageable);
  return { servers, selectedId: selected?.discordId ?? null, days, analytics };
}
