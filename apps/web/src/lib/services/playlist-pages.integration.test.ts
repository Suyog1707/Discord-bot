// @vitest-environment node
/**
 * Playlist pages and Remove with Undo against a real Postgres and Redis. Use the
 * disposable database of playlist-sync.integration.test.ts:
 *
 *   SYNC_TEST_DATABASE_URL=postgresql://… SYNC_TEST_REDIS_URL=redis://… \
 *     pnpm exec vitest run playlist-pages
 */
import { PrismaClient, syncPlaylistFromSpotify } from '@discord-music/database';
import { ConflictError, NotFoundError } from '@discord-music/shared';
import { closeRedis, createRedisClient, type Redis } from '@discord-music/shared/redis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const url = process.env.SYNC_TEST_DATABASE_URL;
const redisUrl = process.env.SYNC_TEST_REDIS_URL;

const mocks = vi.hoisted(() => ({
  db: null as PrismaClient | null,
  redis: undefined as Redis | undefined,
}));
vi.mock('@/lib/db', () => ({ getDb: () => mocks.db }));
vi.mock('@/lib/redis', () => ({ getReadyRedis: () => Promise.resolve(mocks.redis) }));
vi.mock('@/lib/logger', () => ({ getLogger: () => ({ warn: vi.fn() }) }));

const { getPlaylistPage, pagePlaylistTracks } = await import('./playlist-pages');
const { restorePlaylistTrack, takeOutPlaylistTrack } = await import('./playlist-undo');
const { createPlaylist, updatePlaylist } = await import('./playlists');

describe.runIf(url !== undefined)('playlist pages on PostgreSQL', { timeout: 60_000 }, () => {
  const db = new PrismaClient({
    datasourceUrl: url ?? 'postgresql://test:test@127.0.0.1:1/sync_test',
  });
  mocks.db = db;

  const run = `pages-${String(Date.now())}`;
  const users: string[] = [];
  let redis: Redis | undefined;
  let serial = 0;

  beforeAll(async () => {
    if (redisUrl === undefined) return;
    const logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    redis = createRedisClient({ url: redisUrl, logger: logger as never });
    await redis.connect().catch(() => undefined);
    mocks.redis = redis;
  });
  afterAll(async () => {
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.$disconnect();
    if (redis !== undefined) await closeRedis(redis);
  });

  async function newUser(): Promise<string> {
    const id = `${run}-u${String((serial += 1))}`;
    await db.user.create({ data: { id, discordId: id, username: 'listener' } });
    users.push(id);
    return id;
  }

  const track = (name: string, position: number) => ({
    position,
    encoded: `audio-${name}`,
    identifier: `id-${name}`,
    title: name,
    author: 'Artist',
    durationMs: 1000,
    source: 'YOUTUBE' as const,
    fromSpotify: position % 2 === 0,
  });

  async function newPlaylist(ownerId: string, names: readonly string[]): Promise<string> {
    const { id } = await db.playlist.create({
      data: {
        ownerId,
        name: `List ${String((serial += 1))}`,
        spotifySnapshotId: 'snap',
        trackCount: names.length,
        tracks: { create: names.map(track) },
      },
    });
    return id;
  }

  const rowsOf = (playlistId: string) =>
    db.playlistTrack.findMany({ where: { playlistId }, orderBy: { position: 'asc' } });
  const listOf = (id: string) => db.playlist.findUniqueOrThrow({ where: { id } });

  async function expectWhole(playlistId: string): Promise<void> {
    const rows = await rowsOf(playlistId);
    expect(rows.map((row) => row.position)).toEqual(rows.map((_, index) => index));
    expect((await listOf(playlistId)).trackCount).toBe(rows.length);
  }

  it('reads pages and shows a removal at once', async () => {
    const user = await newUser();
    const id = await newPlaylist(user, ['c', 'a', 'b']);
    const page = await getPlaylistPage(user, id, { sort: 'title', limit: 2 });
    expect(page.tracks.items.map((item) => item.title)).toEqual(['a', 'b']);
    expect(page.playlist).toMatchObject({ trackCount: 3, totalMs: 3000, sync: null });
    await takeOutPlaylistTrack(user, id, page.tracks.items[0]?.id ?? '');
    expect(await pagePlaylistTracks(user, id)).toMatchObject({ total: 2 });
    await expect(getPlaylistPage(await newUser(), id)).rejects.toBeInstanceOf(NotFoundError);
  });

  it('refuses a name that is already used, on create and on rename', async () => {
    const user = await newUser();
    await createPlaylist(user, { name: 'Taken' });
    const other = await createPlaylist(user, { name: 'Free' });
    for (const attempt of [
      () => createPlaylist(user, { name: 'Taken' }),
      () => updatePlaylist(user, other.id, { name: 'Taken' }),
    ]) {
      await expect(attempt()).rejects.toMatchObject({
        statusCode: 409,
        message: 'You already have a playlist called “Taken”.',
      });
    }
  });

  describe.runIf(redisUrl !== undefined)('Remove with Undo', () => {
    const names = ['a', 'b', 'c', 'd', 'e'];

    async function takeOut(user: string, playlistId: string, name: string): Promise<string> {
      const row = (await rowsOf(playlistId)).find((one) => one.title === name);
      const { undoToken } = await takeOutPlaylistTrack(user, playlistId, row?.id ?? '');
      expect(undoToken).not.toBeNull();
      return undoToken ?? '';
    }

    it.each(['a', 'c', 'e'])('puts "%s" back exactly where it was', async (name) => {
      const user = await newUser();
      const id = await newPlaylist(user, names);
      const before = await rowsOf(id);
      const token = await takeOut(user, id, name);
      await expectWhole(id);
      await db.playlist.update({ where: { id }, data: { spotifySnapshotId: 'snap' } });

      await restorePlaylistTrack(user, token);
      expect(await rowsOf(id)).toEqual(before);
      await expectWhole(id);
      expect((await listOf(id)).spotifySnapshotId).toBeNull();
      await expect(restorePlaylistTrack(user, token)).rejects.toBeInstanceOf(NotFoundError);
    });

    it('keeps its place by a neighbour when the playlist has changed', async () => {
      const user = await newUser();
      const id = await newPlaylist(user, names);
      const token = await takeOut(user, id, 'c');
      // The song before it goes too, so it returns in front of the one after.
      await takeOut(user, id, 'b');
      await takeOut(user, id, 'a');
      await restorePlaylistTrack(user, token);
      expect((await rowsOf(id)).map((row) => row.title)).toEqual(['c', 'd', 'e']);
      await expectWhole(id);
    });

    it('does nothing for another user', async () => {
      const [user, other] = [await newUser(), await newUser()];
      const id = await newPlaylist(user, names);
      const row = (await rowsOf(id))[0]?.id ?? '';
      await expect(takeOutPlaylistTrack(other, id, row)).rejects.toBeInstanceOf(NotFoundError);
      const token = await takeOut(user, id, 'b');
      await expect(restorePlaylistTrack(other, token)).rejects.toBeInstanceOf(NotFoundError);
      expect(await rowsOf(id)).toHaveLength(4);
    });

    it('does not double a song a sync has brought back', async () => {
      const user = await newUser();
      const songs = ['x', 'y', 'z'].map((spotifyId) => ({
        spotifyId,
        title: spotifyId,
        author: 'Artist',
        durationMs: 1000,
        uri: null,
        artworkUrl: null,
      }));
      const sync = () =>
        syncPlaylistFromSpotify(db, {
          ownerId: user,
          spotifyId: 'mix',
          name: 'Mix',
          snapshotId: 'one',
          list: { songs, skipped: [], notRead: 0, complete: true },
        });
      const { playlistId } = await sync();
      const token = await takeOut(user, playlistId, 'y');
      await sync();
      await restorePlaylistTrack(user, token);
      expect((await rowsOf(playlistId)).map((row) => row.title)).toEqual(['x', 'y', 'z']);
      await expectWhole(playlistId);
    });

    it('restores both copies of one song, in the order they were removed', async () => {
      const user = await newUser();
      const id = await newPlaylist(user, ['a', 'b']);
      await db.playlistTrack.create({ data: { ...track('a', 2), playlistId: id } });
      await db.playlist.update({ where: { id }, data: { trackCount: 3 } });
      const before = await rowsOf(id);
      const first = await takeOut(user, id, 'a');
      const second = await takeOut(user, id, 'a');

      await restorePlaylistTrack(user, first);
      await restorePlaylistTrack(user, second);
      expect((await rowsOf(id)).map((row) => row.id).sort()).toEqual(
        before.map((row) => row.id).sort(),
      );
      await expectWhole(id);
    });

    it('does not double an own song that a sync has added from Spotify', async () => {
      const user = await newUser();
      const sync = (snapshotId: string, titles: readonly string[]) =>
        syncPlaylistFromSpotify(db, {
          ownerId: user,
          spotifyId: 'mix',
          name: 'Mix',
          snapshotId,
          list: {
            songs: titles.map((title) => ({
              spotifyId: title,
              title,
              author: 'Artist',
              durationMs: 1000,
              uri: null,
              artworkUrl: null,
            })),
            skipped: [],
            notRead: 0,
            complete: true,
          },
        });
      const { playlistId } = await sync('one', ['x']);
      await db.playlistTrack.create({
        data: { ...track('Hello', 1), fromSpotify: false, playlistId },
      });
      await db.playlist.update({ where: { id: playlistId }, data: { trackCount: 2 } });

      const token = await takeOut(user, playlistId, 'Hello');
      await sync('two', ['x', 'Hello']);
      await restorePlaylistTrack(user, token);
      expect((await rowsOf(playlistId)).map((row) => row.title)).toEqual(['x', 'Hello']);
      await expectWhole(playlistId);
    });

    it('refuses when the playlist is full or gone', async () => {
      const user = await newUser();
      const full = Array.from({ length: 500 }, (_, index) => `s${String(index)}`);
      const id = await newPlaylist(user, full);
      const token = await takeOut(user, id, 's1');
      await db.playlistTrack.create({ data: { ...track('new', 499), playlistId: id } });
      await db.playlist.update({ where: { id }, data: { trackCount: 500 } });
      await expect(restorePlaylistTrack(user, token)).rejects.toBeInstanceOf(ConflictError);
      await db.playlist.delete({ where: { id } });
      await expect(restorePlaylistTrack(user, token)).rejects.toBeInstanceOf(NotFoundError);
    });
  });
});
