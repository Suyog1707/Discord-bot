// @vitest-environment node
/**
 * History and analytics against a real Postgres, because what is under test is
 * SQL. Use only a dedicated disposable database with the migrations applied:
 *
 *   HISTORY_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run history
 */
import { PrismaClient, type Prisma } from '@discord-music/database';
import { ForbiddenError, NotFoundError } from '@discord-music/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const url = process.env.HISTORY_TEST_DATABASE_URL;

const mocks = vi.hoisted(() => ({
  db: null as PrismaClient | null,
  guildId: '',
  servers: [] as { discordId: string; botPresent: boolean; name: string }[],
  redis: new Map<string, string>(),
  getReadyRedis: vi.fn(),
  requireManagedGuild: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ getDb: () => mocks.db }));
vi.mock('@/lib/authz', () => ({ requireManagedGuild: mocks.requireManagedGuild }));
vi.mock('@/lib/services/guilds', () => ({ listServers: () => Promise.resolve(mocks.servers) }));
vi.mock('@/lib/redis', () => ({ getReadyRedis: mocks.getReadyRedis }));
vi.mock('@/lib/logger', () => ({ getLogger: () => ({ warn: vi.fn() }) }));

const { countHistory, listHistory, pageHistory, removeHistoryEntry } = await import('./history');
const { getGuildAnalytics, listAnalyticsServers } = await import('./analytics');
const { pageFavorites, removeFavorite } = await import('./favorites');
const { pageDislikesForUser, removeDislikesForUser } = await import('./dislikes');
const { restoreDislikes, restoreFavorite, takeOutDislikes, takeOutFavorite } =
  await import('./undo');
const { clearUserCache } = await import('./user-cache');

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

describe.runIf(url !== undefined)('history and analytics against PostgreSQL', () => {
  // A session far from UTC, so a date bucketed in local time would show.
  const zoned = new URL(url ?? 'postgresql://test:test@127.0.0.1:1/history_test');
  zoned.searchParams.set('options', '-c TimeZone=Pacific/Kiritimati');
  // `URLSearchParams` writes spaces as `+`, which Postgres takes literally.
  const db = new PrismaClient({ datasourceUrl: zoned.href.replaceAll('+', '%20') });
  mocks.db = db;

  const run = `it-${String(Date.now())}`;
  const users: string[] = [];
  const guilds: string[] = [];
  let serial = 0;

  async function newUser(): Promise<string> {
    const id = `${run}-u${String((serial += 1))}`;
    await db.user.create({ data: { id, discordId: id, username: 'listener' } });
    users.push(id);
    return id;
  }

  async function newGuild(): Promise<string> {
    const id = `${run}-g${String((serial += 1))}`;
    await db.guild.create({ data: { id, discordId: `d-${id}`, name: id, isActive: true } });
    guilds.push(id);
    mocks.guildId = id;
    return id;
  }

  type Play = Partial<Prisma.SongHistoryCreateManyInput>;
  const row = (userId: string | null, play: Play): Prisma.SongHistoryCreateManyInput => ({
    id: `${run}-p${String((serial += 1))}`,
    guildId: mocks.guildId,
    userId,
    identifier: 'abc',
    title: 'Song',
    author: 'Artist',
    durationMs: 200_000,
    playedMs: 200_000,
    source: 'YOUTUBE',
    playedAt: new Date(Date.now() - HOUR),
    ...play,
  });
  async function play(userId: string | null, ...plays: Play[]): Promise<string[]> {
    const data = plays.map((one) => row(userId, one));
    await db.songHistory.createMany({ data });
    // Written behind the dashboard's back, as the bot does.
    if (userId !== null) clearUserCache(userId);
    return data.map((one) => one.id ?? '');
  }
  const ago = (ms: number) => new Date(Date.now() - ms);

  /** Every page, following the cursor. */
  async function everyPage(userId: string, limit: number) {
    const ids: string[] = [];
    let cursor: string | null = null;
    do {
      const page: Awaited<ReturnType<typeof pageHistory>> = await pageHistory(userId, {
        cursor,
        limit,
      });
      ids.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    return ids;
  }

  beforeAll(async () => {
    await newGuild();
  });
  beforeEach(() => {
    mocks.redis.clear();
    mocks.requireManagedGuild
      .mockReset()
      .mockImplementation(() => Promise.resolve({ guild: { id: mocks.guildId } }));
    mocks.getReadyRedis.mockReset().mockResolvedValue({
      get: (key: string) => Promise.resolve(mocks.redis.get(key) ?? null),
      set: (key: string, value: string) => Promise.resolve(mocks.redis.set(key, value)),
      del: (key: string) => Promise.resolve(mocks.redis.delete(key)),
    });
  });
  afterAll(async () => {
    await db.guild.deleteMany({ where: { id: { in: guilds } } });
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.$disconnect();
  });

  it('lists a song once, with its latest qualifying play', async () => {
    const user = await newUser();
    const ids = await play(
      user,
      { playedAt: ago(5 * HOUR) },
      { playedAt: ago(4 * HOUR), title: '  SONG ', author: 'artist - Topic' },
      { playedAt: ago(3 * HOUR), author: 'ARTIST', source: 'SPOTIFY', identifier: 'other' },
      // Newer, but under half: it does not count as the latest play.
      { playedAt: ago(HOUR), playedMs: 1_000 },
    );

    const page = await pageHistory(user);

    expect(page).toMatchObject({ total: 1, nextCursor: null });
    expect(page.items.map((item) => [item.id, item.source, item.uri])).toEqual([
      [ids[2], 'spotify', null],
    ]);
    await expect(countHistory(user)).resolves.toBe(1);
    await expect(listHistory(user)).resolves.toEqual(page.items);
  });

  it('keeps other versions and other artists apart', async () => {
    const user = await newUser();
    await play(
      user,
      {},
      { title: 'Song (Live)' },
      { title: 'Song (Remix)' },
      { title: 'Song!' },
      { author: 'Somebody Else' },
      { author: 'Artist - Topical' },
      { title: 'So ng' },
    );
    await expect(countHistory(user)).resolves.toBe(7);
  });

  it('collapses any run of whitespace', async () => {
    const user = await newUser();
    await play(user, { title: 'A  Long\tSong' }, { title: ' a long song\n' });
    await expect(countHistory(user)).resolves.toBe(1);
  });

  it('merges no-break spaces with plain ones, before the Topic suffix too', async () => {
    const user = await newUser();
    await play(
      user,
      { title: 'A B', author: 'Artist' },
      { title: 'A\u00a0B', author: 'Artist\u00a0- Topic' },
      { title: 'A\u2007B', author: 'Artist -\u2007Topic' },
      { title: 'A\u202fB', author: 'Artist\u202f-\u202fTopic' },
      { title: '\u00a0a \u00a0\u2007 b\u202f', author: '\u00a0Artist' },
    );
    await expect(countHistory(user)).resolves.toBe(1);
  });

  it('only drops " - Topic" from the end of an author', async () => {
    const user = await newUser();
    const authors = [
      'Artist',
      'Artist - Topical',
      'Artistal',
      'Artist - Topic Band',
      'Artist Band',
    ];
    await play(user, ...authors.map((author, n) => ({ author, playedAt: ago((n + 1) * HOUR) })));

    const { items, total } = await pageHistory(user);

    expect(total).toBe(5);
    expect(items.map((item) => item.author)).toEqual(authors);
  });

  it('leaves out a play of unknown length', async () => {
    const user = await newUser();
    await play(user, { durationMs: 0 }, { title: 'Stream', durationMs: 0, playedMs: 0 });
    await expect(pageHistory(user)).resolves.toMatchObject({ items: [], total: 0 });
    await expect(countHistory(user)).resolves.toBe(0);
  });

  it('pages every song once, in order, through repeats and equal times', async () => {
    const user = await newUser();
    const plays: Play[] = [];
    for (let song = 0; song < 130; song += 1) {
      // Ten songs share each moment, so pages break inside a tie.
      const at = ago(HOUR + Math.floor(song / 10) * HOUR);
      plays.push({ title: `Track ${String(song)}`, playedAt: at });
      plays.push({ title: `TRACK  ${String(song)}`, playedAt: new Date(+at - 30 * DAY) });
    }
    const ids = await play(user, ...plays);
    const latest = plays
      .map((one, index) => ({ id: ids[index] ?? '', at: +(one.playedAt as Date), index }))
      .filter(({ index }) => index % 2 === 0)
      .sort((a, b) => b.at - a.at || (a.id < b.id ? 1 : -1))
      .map(({ id }) => id);

    await expect(everyPage(user, 7)).resolves.toEqual(latest);
    const first = await pageHistory(user);
    expect(first.items).toHaveLength(50);
    expect(first.total).toBe(130);
    await expect(listHistory(user)).resolves.toHaveLength(100);
    await expect(everyPage(user, 100)).resolves.toEqual(latest);
  });

  it('does not repeat or skip when a song is replayed or removed between pages', async () => {
    const user = await newUser();
    const ids = await play(
      user,
      ...[1, 2, 3, 4, 5].map((n) => ({ title: `T${String(n)}`, playedAt: ago(n * HOUR) })),
    );
    const first = await pageHistory(user, { limit: 2 });
    // T1 (already shown) and T4 (still to come) are replayed; the cursor's own
    // row, T2, is removed.
    await play(user, { title: 'T1' }, { title: 'T4' });
    await removeHistoryEntry(user, ids[1] ?? '');

    const second = await pageHistory(user, { limit: 2, cursor: first.nextCursor });

    expect(second.items.map((item) => item.title)).toEqual(['T3', 'T5']);
    expect(second).toMatchObject({ total: 4, nextCursor: null });
  });

  it('still reports the total past the last page', async () => {
    const user = await newUser();
    await play(user, {});
    const cursor = Buffer.from('["newest","2000-01-01T00:00:00.000Z","x"]').toString('base64url');
    await expect(pageHistory(user, { cursor })).resolves.toEqual({
      items: [],
      nextCursor: null,
      total: 1,
    });
    await expect(pageHistory(await newUser())).resolves.toMatchObject({ items: [], total: 0 });
  });

  it('removes every play of the song, hidden ones too, and only the listener’s', async () => {
    const user = await newUser();
    const other = await newUser();
    const [listed] = await play(
      user,
      {},
      { title: 'SONG', author: 'Artist - Topic', source: 'SOUNDCLOUD' },
      { playedMs: 100 },
      { durationMs: 0 },
      { title: 'Song (Live)' },
    );
    const [theirs] = await play(other, {});

    await expect(removeHistoryEntry(other, listed ?? '')).rejects.toBeInstanceOf(NotFoundError);
    await expect(removeHistoryEntry(user, theirs ?? '')).rejects.toBeInstanceOf(NotFoundError);
    await expect(removeHistoryEntry(user, 'no-such-id')).rejects.toBeInstanceOf(NotFoundError);
    await expect(db.songHistory.count({ where: { userId: user } })).resolves.toBe(5);

    await removeHistoryEntry(user, listed ?? '');

    const left = await db.songHistory.findMany({ where: { userId: user } });
    expect(left.map((one) => one.title)).toEqual(['Song (Live)']);
    await expect(db.songHistory.count({ where: { userId: other } })).resolves.toBe(1);
  });

  it('keeps the same title by another artist when removing', async () => {
    const user = await newUser();
    const [listed] = await play(user, {}, { author: 'Somebody Else' });

    await removeHistoryEntry(user, listed ?? '');

    const left = await db.songHistory.findMany({ where: { userId: user } });
    expect(left.map((one) => one.author)).toEqual(['Somebody Else']);
  });

  it('remembers no server the user may not manage', async () => {
    mocks.requireManagedGuild.mockRejectedValue(new ForbiddenError('No.'));

    await expect(getGuildAnalytics('intruder', 'discord')).rejects.toBeInstanceOf(ForbiddenError);

    // The write is not awaited by the service, so give a wrong one time to land.
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(mocks.getReadyRedis).not.toHaveBeenCalled();
    expect(mocks.redis.size).toBe(0);
  });

  it('counts different songs past the length of either list', async () => {
    await newGuild();
    const user = await newUser();
    await play(
      user,
      ...Array.from({ length: 31 }, (_, index) => ({
        title: `Song ${String(index)}`,
        identifier: `id-${String(index)}`,
        playedAt: ago((index + 1) * HOUR),
      })),
    );
    const month = await getGuildAnalytics(user, 'discord');
    expect(month.uniqueTracks).toBe(31);
    expect(month.recentPlays).toHaveLength(25);
    expect(month.recentPlays[0]).not.toHaveProperty('songs');
  });

  it('counts every play in analytics but lists each song once', async () => {
    await newGuild();
    const user = await newUser();
    await play(
      user,
      { playedAt: ago(3 * HOUR), skipped: true },
      { playedAt: ago(2 * HOUR), title: 'song', author: 'Artist - Topic' },
      { playedAt: ago(HOUR) },
    );
    // Autoplay, with no listener and no link.
    await play(null, { title: 'Another', identifier: 'def', playedAt: ago(40 * DAY) });

    const month = await getGuildAnalytics(user, 'discord');

    expect(month).toMatchObject({ days: 30, totalPlays: 3, uniqueTracks: 1 });
    expect(month.skipRate).toBeCloseTo(1 / 3);
    expect(month.topTracks.map((track) => track.plays)).toEqual([2, 1]);
    expect(month.recentPlays.map((one) => [one.title, one.uri, one.source])).toEqual([
      ['Song', null, 'youtube'],
    ]);
    const quarter = await getGuildAnalytics(user, 'discord', 90);
    expect(quarter.totalPlays).toBe(4);
    expect(quarter.recentPlays.map((one) => one.title)).toEqual(['Song', 'Another']);
    expect(() => JSON.stringify(quarter)).not.toThrow();
  });

  it('shows the 25 latest songs, not the latest 25 plays', async () => {
    await newGuild();
    await play(
      null,
      ...Array.from({ length: 30 }, (_, n) => ({
        title: `T${String(n)}`,
        playedAt: ago((n + 2) * HOUR),
      })),
      ...Array.from({ length: 40 }, () => ({ title: 'Loop', playedAt: ago(HOUR) })),
    );
    const { recentPlays } = await getGuildAnalytics('nobody', 'discord');
    expect(recentPlays.map((one) => one.title)).toEqual([
      'Loop',
      ...Array.from({ length: 24 }, (_, n) => `T${String(n)}`),
    ]);
  });

  it('dates plays in UTC, fills empty days and caps the time heard', async () => {
    await newGuild();
    const zone = await db.$queryRaw<{ TimeZone: string }[]>`SHOW TimeZone`;
    expect(zone[0]?.TimeZone).toBe('Pacific/Kiritimati');
    // 23:30 UTC yesterday is already today in the session's zone.
    const midnight = Math.floor(Date.now() / DAY) * DAY;
    const late = new Date(midnight - DAY / 48);
    await play(
      null,
      { playedAt: late, playedMs: 900_000, durationMs: 200_000 },
      { playedAt: late, playedMs: 50_000 },
      // A stream has no length to cap at.
      { playedAt: ago(3 * DAY), playedMs: 7_000, durationMs: 0 },
      { playedAt: ago(8 * DAY) },
    );

    const week = await getGuildAnalytics('nobody', 'discord', 7);

    expect(week.listeningMs).toBe(257_000);
    expect(week.daily).toHaveLength(8);
    expect(week.daily.at(0)?.date).toBe(new Date(Date.now() - 7 * DAY).toISOString().slice(0, 10));
    expect(week.daily.at(-1)?.date).toBe(new Date().toISOString().slice(0, 10));
    const yesterday = new Date(midnight - DAY).toISOString().slice(0, 10);
    expect(week.daily.find((day) => day.date === yesterday)?.plays).toBe(2);
    expect(week.daily.reduce((sum, day) => sum + day.plays, 0)).toBe(week.totalPlays);
  });

  it('answers an empty window with zeroes', async () => {
    await newGuild();
    const empty = await getGuildAnalytics('nobody', 'discord', 90);
    expect(empty).toMatchObject({ totalPlays: 0, listeningMs: 0, recentPlays: [], skipRate: 0 });
    expect(empty.daily).toHaveLength(91);
  });

  it('adds 30-day plays and the last viewed server to the list', async () => {
    const quiet = await newGuild();
    const busy = await newGuild();
    await play(null, {}, {}, { playedAt: ago(31 * DAY) });
    mocks.servers = [
      { discordId: `d-${busy}`, botPresent: true, name: 'a' },
      { discordId: `d-${quiet}`, botPresent: true, name: 'b' },
      { discordId: 'absent', botPresent: false, name: 'c' },
    ];
    const summary = async () =>
      (await listAnalyticsServers('viewer')).map((one) => [one.name, one.plays30d, one.lastViewed]);

    await expect(summary()).resolves.toEqual([
      ['a', 2, false],
      ['b', 0, false],
      ['c', 0, false],
    ]);
    await getGuildAnalytics('viewer', `d-${quiet}`);
    await vi.waitFor(() => {
      expect(mocks.redis.get('analytics:last-viewed:viewer')).toBe(`d-${quiet}`);
    });
    await expect(summary()).resolves.toMatchObject([{}, ['b', 0, true], {}]);
    mocks.redis.set('analytics:last-viewed:viewer', 'no-longer-managed');
    await expect(summary()).resolves.toMatchObject([['a', 2, false], ['b', 0, false], {}]);
  });

  // Sorting and search, the same pager behind all three lists.
  interface Song {
    readonly title: string;
    readonly author: string;
    /** Minutes ago; several songs share each, so pages break inside a tie. */
    readonly age: number;
  }
  const titles = ['Same', 'same', 'Ärger', 'zebra', 'Żółć', '東京', 'alpha beta', '100% _real_'];
  const authors = ['Twin', 'Ólafur', 'Gamma Ray', 'Delta'];
  const songs: readonly Song[] = titles.flatMap((title, t) =>
    authors.map((author, a) => ({
      title,
      // History groups ignoring case, so the two "same" titles need their own artists.
      author: t === 1 ? `${author} two` : author,
      age: (t + a) % 3,
    })),
  );

  type Page = Awaited<ReturnType<typeof pageHistory | typeof pageFavorites>>;
  interface List {
    readonly name: string;
    readonly seed: (userId: string) => Promise<unknown>;
    readonly page: (userId: string, query: Parameters<typeof pageHistory>[1]) => Promise<unknown>;
  }
  const minutes = (age: number) => new Date(Date.UTC(2026, 0, 1, 0, -age));
  const lists: readonly List[] = [
    {
      name: 'history',
      seed: (userId) =>
        play(
          userId,
          ...songs.map(({ title, author, age }) => ({ title, author, playedAt: minutes(age) })),
        ),
      page: (userId, query) => pageHistory(userId, query),
    },
    {
      name: 'favorites',
      seed: (userId) =>
        db.favoriteTrack.createMany({
          data: songs.map(({ title, author, age }, n) => ({
            userId,
            identifier: String(n),
            title,
            author,
            durationMs: 1,
            source: 'YOUTUBE' as const,
            createdAt: minutes(age),
          })),
        }),
      page: (userId, query) => pageFavorites(userId, query),
    },
    {
      name: 'dislikes',
      seed: (userId) =>
        db.dislikedTrack.createMany({
          data: songs.map(({ title, author, age }, n) => ({
            userId,
            trackKey: `key-${String(n)}`,
            title,
            author,
            createdAt: minutes(age),
          })),
        }),
      page: (userId, query) => pageDislikesForUser({ id: userId }, query),
    },
  ];

  interface Item {
    id?: string;
    trackKey?: string;
    title: string;
    author: string;
  }
  async function walk(list: List, userId: string, query: object, limit = 5) {
    const items: Item[] = [];
    const totals = new Set<number>();
    let cursor: string | null = null;
    do {
      const page = (await list.page(userId, { ...query, limit, cursor })) as Page;
      items.push(...(page.items as unknown as Item[]));
      totals.add(page.total);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return { items, totals: [...totals] };
  }
  const nameOf = (song: { title: string; author: string }) => `${song.title} / ${song.author}`;

  describe.each(lists)('the $name list', (list) => {
    it.each(['newest', 'oldest', 'title', 'artist'] as const)(
      'walks every song once by %s',
      async (sort) => {
        const user = await newUser();
        await list.seed(user);

        const { items, totals } = await walk(list, user, { sort });

        expect(totals).toEqual([songs.length]);
        expect(items.map(nameOf).sort()).toEqual(songs.map(nameOf).sort());
        // One page holds them all, so its order is the database's own.
        const whole = (await list.page(user, { sort, limit: 100 })) as Page;
        expect(items).toEqual(whole.items);
        if (sort === 'newest' || sort === 'oldest') {
          const ages = items.map((item) => songs.find((s) => nameOf(s) === nameOf(item))?.age ?? 0);
          expect(ages).toEqual([...ages].sort((a, b) => (sort === 'newest' ? a - b : b - a)));
        } else {
          const field = sort === 'title' ? 'title' : 'author';
          const values = items.map((item) => item[field].toLowerCase());
          const ordered = await db.$queryRaw<{ v: string }[]>`
            SELECT v FROM unnest(${values}::text[]) AS v ORDER BY v`;
          expect(values).toEqual(ordered.map((row) => row.v));
        }
      },
    );

    it('searches title and artist, every word, with % and _ as themselves', async () => {
      const user = await newUser();
      await list.seed(user);
      const count = async (q: string) => (await walk(list, user, { q })).items.length;

      await expect(count('ZEBRA')).resolves.toBe(4);
      await expect(count('  gamma   ALPHA ')).resolves.toBe(1);
      await expect(count('żół ólaf')).resolves.toBe(1);
      await expect(count('%')).resolves.toBe(4);
      await expect(count('_real_')).resolves.toBe(4);
      await expect(count('a_p')).resolves.toBe(0);
      await expect(list.page(user, { q: 'nothing here' })).resolves.toEqual({
        items: [],
        nextCursor: null,
        total: 0,
      });
      await expect(walk(list, user, { q: 'zebra', sort: 'artist' }, 3)).resolves.toMatchObject({
        totals: [4],
      });
    });

    it('survives a search with half an emoji in it', async () => {
      const user = await newUser();
      await list.seed(user);
      await expect(walk(list, user, { q: 'zebra\uD83C' })).resolves.toMatchObject({
        totals: [4],
      });
    });

    it('shows each user only their own rows', async () => {
      const [mine, theirs] = [await newUser(), await newUser()];
      await list.seed(mine);
      await list.seed(theirs);

      const a = (await walk(list, mine, {})).items.map((item) => item.id ?? item.trackKey);
      const b = (await walk(list, theirs, {})).items.map((item) => item.id ?? item.trackKey);

      expect(a).toHaveLength(songs.length);
      expect(b).toHaveLength(songs.length);
      // Dislike keys are per user and may repeat; row ids may not.
      if (list.name !== 'dislikes') expect(a.filter((id) => b.includes(id))).toEqual([]);
    });
  });

  it.each(['newest', 'oldest', 'title', 'artist'] as const)(
    'breaks a full tie by id when paging by %s',
    async (sort) => {
      const user = await newUser();
      await db.favoriteTrack.createMany({
        data: Array.from({ length: 7 }, (_, n) => ({
          userId: user,
          identifier: String(n),
          title: n % 2 === 0 ? 'Twin' : 'TWIN',
          author: 'Artist',
          durationMs: 1,
          source: 'YOUTUBE' as const,
          createdAt: minutes(0),
        })),
      });
      const list = lists[1];
      if (list === undefined) throw new Error('No favorites list.');
      const { items } = await walk(list, user, { sort }, 2);
      expect(new Set(items.map((item) => item.id)).size).toBe(7);
      expect(items).toHaveLength(7);
    },
  );

  it('takes a favorite out and puts the identical row back, for its owner only', async () => {
    const [user, other] = [await newUser(), await newUser()];
    await lists[1]?.seed(user);
    await lists[1]?.seed(other);
    const rows = () =>
      db.favoriteTrack.findMany({ where: { userId: user }, orderBy: { id: 'asc' } });
    const before = await rows();
    const id = before[0]?.id ?? '';

    await expect(takeOutFavorite(other, id)).rejects.toBeInstanceOf(NotFoundError);
    await expect(removeFavorite(other, id)).rejects.toBeInstanceOf(NotFoundError);
    await pageFavorites(user);
    const { undoToken } = await takeOutFavorite(user, id);
    await expect(pageFavorites(user)).resolves.toMatchObject({ total: songs.length - 1 });
    await expect(restoreFavorite(other, undoToken ?? '')).rejects.toThrow('no longer be undone');
    await expect(restoreFavorite(user, 'nonsense')).rejects.toBeInstanceOf(NotFoundError);

    await restoreFavorite(user, undoToken ?? '');

    await expect(rows()).resolves.toEqual(before);
    await expect(pageFavorites(user)).resolves.toMatchObject({ total: songs.length });
    await expect(restoreFavorite(user, undoToken ?? '')).rejects.toBeInstanceOf(NotFoundError);
    await expect(db.favoriteTrack.count({ where: { userId: other } })).resolves.toBe(songs.length);
  });

  it('takes dislikes out and puts the identical rows back, up to the cap', async () => {
    const [user, other] = [await newUser(), await newUser()];
    await lists[2]?.seed(user);
    await lists[2]?.seed(other);
    const rows = () =>
      db.dislikedTrack.findMany({ where: { userId: user }, orderBy: { id: 'asc' } });
    const before = await rows();
    const keys = ['key-0', 'key-1', 'key-1', 'not-there'];

    const { removed, undoToken } = await takeOutDislikes(user, keys);
    expect(removed).toBe(2);
    await expect(db.dislikedTrack.count({ where: { userId: other } })).resolves.toBe(songs.length);
    await expect(restoreDislikes(other, undoToken ?? '')).rejects.toBeInstanceOf(NotFoundError);

    const filler = Array.from({ length: 500 - (songs.length - 2) }, (_, n) => ({
      userId: user,
      trackKey: `filler-${String(n)}`,
      title: 'f',
      author: 'f',
    }));
    await db.dislikedTrack.createMany({ data: filler });
    await expect(restoreDislikes(user, undoToken ?? '')).rejects.toThrow('up to 500');
    await removeDislikesForUser(
      { id: user, discordId: user },
      filler.map((row) => row.trackKey),
    );

    await expect(restoreDislikes(user, undoToken ?? '')).resolves.toEqual({ restored: 2 });
    await expect(rows()).resolves.toEqual(before);
    await expect(takeOutDislikes(user, ['not-there'])).resolves.toEqual({
      removed: 0,
      undoToken: null,
    });
  });

  it('keeps to the dislike cap when restores overlap', async () => {
    const user = await newUser();
    const dislikes = (prefix: string, length: number) =>
      Array.from({ length }, (_, n) => ({
        userId: user,
        trackKey: `${prefix}-${String(n)}`,
        title: 't',
        author: 'a',
      }));
    const tokens: string[] = [];
    for (const batch of ['a', 'b', 'c', 'd']) {
      const rows = dislikes(batch, 100);
      await db.dislikedTrack.createMany({ data: rows });
      const taken = await takeOutDislikes(
        user,
        rows.map((row) => row.trackKey),
      );
      tokens.push(taken.undoToken ?? '');
    }
    // Room for exactly one of the four.
    await db.dislikedTrack.createMany({ data: dislikes('held', 400) });

    const results = await Promise.allSettled(tokens.map((token) => restoreDislikes(user, token)));

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    await expect(db.dislikedTrack.count({ where: { userId: user } })).resolves.toBe(500);
  });

  it('keeps to the favorites cap when restores overlap', async () => {
    const user = await newUser();
    const favorite = (identifier: string) => ({
      userId: user,
      identifier,
      title: 't',
      author: 'a',
      durationMs: 1,
      source: 'YOUTUBE' as const,
    });
    const tokens: string[] = [];
    for (const identifier of ['a', 'b', 'c', 'd']) {
      const { id } = await db.favoriteTrack.create({ data: favorite(identifier) });
      tokens.push((await takeOutFavorite(user, id)).undoToken ?? '');
    }
    await db.favoriteTrack.createMany({
      data: Array.from({ length: 499 }, (_, n) => favorite(`held-${String(n)}`)),
    });

    const results = await Promise.allSettled(tokens.map((token) => restoreFavorite(user, token)));

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    await expect(db.favoriteTrack.count({ where: { userId: user } })).resolves.toBe(500);
  });

  it('asks to try an Undo again when another change holds the user too long', async () => {
    const user = await newUser();
    const { id } = await db.favoriteTrack.create({
      data: {
        userId: user,
        identifier: 'x',
        title: 't',
        author: 'a',
        durationMs: 1,
        source: 'YOUTUBE',
      },
    });
    const token = (await takeOutFavorite(user, id)).undoToken ?? '';
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let locked = (): void => undefined;
    const isLocked = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const other = db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${user} FOR UPDATE`;
        locked();
        await held;
      },
      { timeout: 20_000 },
    );
    await isLocked;
    await expect(restoreFavorite(user, token)).rejects.toThrow('Try again in a moment.');
    release();
    await other;
    await restoreFavorite(user, token);
    await expect(db.favoriteTrack.count({ where: { userId: user } })).resolves.toBe(1);
  }, 20_000);

  it('works without Redis, whether it is unset, failing or silent', async () => {
    const guild = await newGuild();
    mocks.servers = [{ discordId: `d-${guild}`, botPresent: true, name: 'a' }];
    for (const broken of [
      () => Promise.resolve(undefined),
      () => Promise.reject(new Error('down')),
      () => new Promise(() => undefined),
    ]) {
      mocks.getReadyRedis.mockImplementation(broken);
      await expect(getGuildAnalytics('viewer', `d-${guild}`)).resolves.toMatchObject({ days: 30 });
      await expect(listAnalyticsServers('viewer')).resolves.toMatchObject([{ lastViewed: false }]);
    }
  });
});
