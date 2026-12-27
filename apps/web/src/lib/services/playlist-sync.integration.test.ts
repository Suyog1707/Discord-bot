// @vitest-environment node
/**
 * The Spotify playlist sync against a real Postgres: what is under test is
 * locking, unique positions and rollback. Use only a dedicated disposable
 * database with the migrations applied:
 *
 *   SYNC_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run playlist-sync
 */
import {
  closePlaylistGap,
  editPlaylistTracks,
  PrismaClient,
  syncedPlaylistIfCurrent,
  syncPlaylistFromSpotify,
  type PlaylistSyncResult,
  type SpotifyPlaylistInput,
} from '@discord-music/database';
import {
  ConflictError,
  LIMITS,
  NotFoundError,
  readSpotifySongs,
  type SpotifySong,
  type SpotifySongList,
} from '@discord-music/shared';
import { afterAll, describe, expect, it, vi } from 'vitest';

const url = process.env.SYNC_TEST_DATABASE_URL;
const MAX = LIMITS.PLAYLIST_MAX_TRACKS;
const NAME_MAX = LIMITS.PLAYLIST_NAME_MAX_LENGTH;
/** Long before any test, so a touched timestamp shows. */
const LONG_AGO = new Date('2020-01-02T03:04:05.678Z');

const range = (count: number, prefix = 's'): string[] =>
  Array.from({ length: count }, (_, index) => `${prefix}${String(index)}`);

const song = (id: string, over: Partial<SpotifySong> = {}): SpotifySong => ({
  spotifyId: id,
  title: `Song ${id}`,
  author: 'Artist',
  durationMs: 180_000,
  uri: `https://open.spotify.com/track/${id}`,
  artworkUrl: null,
  ...over,
});

function listOf(
  songs: readonly (string | SpotifySong)[],
  over: Partial<SpotifySongList> = {},
): SpotifySongList {
  return {
    songs: songs.map((entry) => (typeof entry === 'string' ? song(entry) : entry)),
    skipped: [],
    complete: true,
    notRead: 0,
    ...over,
  };
}

interface OwnSong {
  readonly identifier: string;
  readonly title: string;
}
const own = (name: string): OwnSong => ({ identifier: `yt-${name}`, title: `Own ${name}` });

describe.runIf(url !== undefined)(
  'Spotify playlist sync on PostgreSQL',
  { timeout: 60_000 },
  () => {
    const target = new URL(url ?? 'postgresql://test:test@127.0.0.1:1/sync_test');
    target.searchParams.set('connection_limit', '15');
    const db = new PrismaClient({
      datasourceUrl: target.href,
      log: [{ emit: 'event', level: 'query' }],
    });

    const run = `sync-${String(Date.now())}`;
    const users: string[] = [];

    afterAll(async () => {
      // Playlists and their songs go with their owner.
      await db.user.deleteMany({ where: { id: { in: users } } });
      await db.$disconnect();
    });

    async function newUser(): Promise<string> {
      const id = `${run}-${String(users.length)}`;
      await db.user.create({ data: { id, discordId: id, username: 'listener' } });
      users.push(id);
      return id;
    }

    type Options = Partial<Omit<SpotifyPlaylistInput, 'list' | 'ownerId'>>;
    const sync = (
      ownerId: string,
      songs: readonly (string | SpotifySong)[] | SpotifySongList,
      options: Options = {},
    ): Promise<PlaylistSyncResult> =>
      syncPlaylistFromSpotify(db, {
        ownerId,
        spotifyId: 'sp',
        name: 'Mix',
        snapshotId: 'snap',
        ...options,
        list: 'songs' in songs ? songs : listOf(songs),
      });

    const readRows = (playlistId: string) =>
      db.playlistTrack.findMany({ where: { playlistId }, orderBy: { position: 'asc' } });
    const readPlaylist = (id: string) => db.playlist.findUniqueOrThrow({ where: { id } });

    /** Everything stored for an owner, to show that nothing at all changed. */
    const everything = (ownerId: string) =>
      db.playlist.findMany({
        where: { ownerId },
        orderBy: { id: 'asc' },
        include: { tracks: { orderBy: { id: 'asc' } } },
      });

    /** The rows, once positions run 0, 1, 2… and the stored count is the real one. */
    async function soundRows(playlistId: string) {
      const rows = await readRows(playlistId);
      expect(rows.map((row) => row.position)).toEqual(rows.map((_, index) => index));
      expect((await readPlaylist(playlistId)).trackCount).toBe(rows.length);
      return rows;
    }

    /** `s:id` for a song a sync added, `own:identifier` for one added by hand. */
    const labels = (rows: Awaited<ReturnType<typeof readRows>>): string[] =>
      rows.map((row) =>
        row.fromSpotify
          ? `s:${row.identifier.replace('spotify:track:', '')}`
          : `own:${row.identifier}`,
      );

    /** The whole final state. `touched` says whether `updatedAt` had to move. */
    async function expectState(
      playlistId: string,
      expected: { order: readonly string[]; snapshot: string | null; touched?: boolean },
    ) {
      const rows = await soundRows(playlistId);
      expect(labels(rows)).toEqual(expected.order);
      const playlist = await readPlaylist(playlistId);
      expect(playlist.spotifySnapshotId).toBe(expected.snapshot);
      expect(playlist.syncedAt?.getTime()).toBeGreaterThan(LONG_AGO.getTime());
      if (expected.touched === false) expect(playlist.updatedAt).toEqual(LONG_AGO);
      else expect(playlist.updatedAt.getTime()).toBeGreaterThan(LONG_AGO.getTime());
      return rows;
    }

    const backdate = (playlistId: string) =>
      db.playlist.update({
        where: { id: playlistId },
        data: { updatedAt: LONG_AGO, syncedAt: LONG_AGO },
      });

    /** Add a song by hand, the way the services do. */
    const addOwn = (ownerId: string, playlistId: string, { identifier, title }: OwnSong) =>
      editPlaylistTracks(db, { playlistId, ownerId }, async (tx, playlist) => {
        await tx.playlistTrack.create({
          data: {
            playlistId,
            position: playlist.trackCount,
            encoded: 'audio',
            identifier,
            title,
            author: 'Artist',
            durationMs: 1,
            source: 'YOUTUBE',
          },
        });
        await tx.playlist.update({
          where: { id: playlistId },
          data: { trackCount: { increment: 1 } },
        });
      });

    /** Remove a song by hand; quietly nothing when a sync already did. */
    const removeByHand = (ownerId: string, playlistId: string, identifier: string) =>
      editPlaylistTracks(db, { playlistId, ownerId }, async (tx) => {
        const row = await tx.playlistTrack.findFirst({
          where: { playlistId, identifier },
          orderBy: { position: 'asc' },
        });
        if (row === null) return;
        await tx.playlistTrack.delete({ where: { id: row.id } });
        await closePlaylistGap(tx, playlistId, row.position);
        await tx.playlist.update({
          where: { id: playlistId },
          data: { trackCount: { decrement: 1 } },
        });
      });

    async function waitForBlocked(count: number): Promise<void> {
      await vi.waitFor(
        async () => {
          const [row] = await db.$queryRaw<{ blocked: number }[]>`
          SELECT count(*)::int AS blocked FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock'`;
          expect(row?.blocked).toBe(count);
        },
        { timeout: 5_000, interval: 25 },
      );
    }

    /** Delete a playlist, holding the transaction open until `work` waits for it. */
    async function deletedUnder<T>(
      playlistId: string,
      work: () => Promise<T>,
    ): Promise<PromiseSettledResult<T>> {
      let pending: Promise<PromiseSettledResult<T>[]> | undefined;
      await db.$transaction(
        async (tx) => {
          await tx.playlist.delete({ where: { id: playlistId } });
          pending = Promise.allSettled([work()]);
          await waitForBlocked(1);
        },
        { timeout: 10_000 },
      );
      const [result] = (await pending) ?? [];
      if (result === undefined) throw new Error('The work never started.');
      return result;
    }

    describe('what a sync changes', () => {
      it('spreads 100 new songs through 300 saved ones without replacing a row', async () => {
        const owner = await newUser();
        const first = await sync(owner, range(300));
        expect(first).toMatchObject({ status: 'imported', added: 300, removed: 0, total: 300 });
        const before = await readRows(first.playlistId);
        await backdate(first.playlistId);

        const mixed = range(300).flatMap((id, index) =>
          index % 3 === 0 ? [`n${String(index / 3)}`, id] : [id],
        );
        const result = await sync(owner, mixed, { snapshotId: 'snap-2' });

        expect(result).toEqual({
          playlistId: first.playlistId,
          name: 'Mix',
          status: 'updated',
          added: 100,
          removed: 0,
          total: 400,
          skipped: [],
          notRead: 0,
        });
        const after = await expectState(first.playlistId, {
          order: mixed.map((id) => `s:${id}`),
          snapshot: 'snap-2',
        });
        // The same rows, untouched but for their place.
        const still = new Map(after.map((row) => [row.id, { ...row, position: 0 }]));
        expect(before.map((row) => still.get(row.id))).toEqual(
          before.map((row) => ({ ...row, position: 0 })),
        );
      });

      it('reverses 300 songs without replacing a row', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, range(300));
        const before = await readRows(playlistId);
        const reversed = range(300).reverse();
        expect(await sync(owner, reversed)).toMatchObject({ added: 0, removed: 0, total: 300 });
        const after = await expectState(playlistId, {
          order: reversed.map((id) => `s:${id}`),
          snapshot: 'snap',
        });
        expect(after.map((row) => row.id)).toEqual(before.map((row) => row.id).reverse());
      });

      it('keeps own songs last, brings back a removed one, drops what Spotify dropped', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a', 'b', 'c', 'd']);
        for (const name of ['x', 'y', 'z']) await addOwn(owner, playlistId, own(name));
        await removeByHand(owner, playlistId, 'spotify:track:b');
        const before = await readRows(playlistId);
        expect(labels(before)).toEqual(['s:a', 's:c', 's:d', 'own:yt-x', 'own:yt-y', 'own:yt-z']);
        await backdate(playlistId);

        const result = await sync(owner, ['e', 'a', 'b', 'c'], { playlistId, snapshotId: 'two' });

        expect(result).toMatchObject({ status: 'updated', added: 2, removed: 1, total: 7 });
        const after = await expectState(playlistId, {
          order: ['s:e', 's:a', 's:b', 's:c', 'own:yt-x', 'own:yt-y', 'own:yt-z'],
          snapshot: 'two',
        });
        const ownRows = (rows: typeof after) =>
          rows.filter((row) => !row.fromSpotify).map((row) => ({ ...row, position: 0 }));
        expect(ownRows(after)).toEqual(ownRows(before));
      });

      it('keeps an own song once while Spotify lists it too, and after Spotify drops it', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a', 'b']);
        await addOwn(owner, playlistId, { identifier: 'spotify:track:m', title: 'Other title' });
        await addOwn(owner, playlistId, { identifier: 'yt-n', title: 'song N (Official Video)' });
        await addOwn(owner, playlistId, own('x'));
        const idOf = async (identifier: string) =>
          (await readRows(playlistId)).find((row) => row.identifier === identifier)?.id;
        const ids = [await idOf('spotify:track:m'), await idOf('yt-n')];

        const listed = await sync(owner, ['a', 'n', 'm', 'b']);
        expect(listed).toMatchObject({ added: 0, removed: 0, total: 5 });
        await expectState(playlistId, {
          order: ['s:a', 'own:yt-n', 'own:spotify:track:m', 's:b', 'own:yt-x'],
          snapshot: 'snap',
        });

        expect(await sync(owner, ['a', 'b'])).toMatchObject({ added: 0, removed: 0, total: 5 });
        await expectState(playlistId, {
          order: ['s:a', 's:b', 'own:yt-n', 'own:spotify:track:m', 'own:yt-x'],
          snapshot: 'snap',
        });
        expect([await idOf('spotify:track:m'), await idOf('yt-n')]).toEqual(ids);
      });

      it('matches by name only the same version, and never a row another song has by id', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a']);
        await addOwn(owner, playlistId, { identifier: 'yt-r', title: 'Tune (First Remix)' });
        await addOwn(owner, playlistId, { identifier: 'spotify:track:t2', title: 'Twin' });

        const list = [
          song('r2', { title: 'Tune (Second Remix)' }),
          song('t1', { title: 'Twin' }),
          song('t2', { title: 'Twin' }),
        ];
        expect(await sync(owner, list)).toMatchObject({ added: 2, removed: 1, total: 4 });
        await expectState(playlistId, {
          order: ['s:r2', 's:t1', 'own:spotify:track:t2', 'own:yt-r'],
          snapshot: 'snap',
        });
      });

      it('keeps a song Spotify lists twice twice, and stays put on repeated syncs', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a', 'b', 'a', 'c', 'a']);
        const order = ['s:a', 's:b', 's:a', 's:c', 's:a'];
        const before = await expectState(playlistId, { order, snapshot: 'snap' });
        for (let time = 0; time < 4; time += 1) {
          await backdate(playlistId);
          expect(await sync(owner, ['a', 'b', 'a', 'c', 'a'])).toMatchObject({
            status: 'up_to_date',
            added: 0,
            removed: 0,
            total: 5,
          });
          const rows = await expectState(playlistId, { order, snapshot: 'snap', touched: false });
          expect(rows).toEqual(before);
        }

        expect(await sync(owner, ['c', 'a', 'b'])).toMatchObject({
          added: 0,
          removed: 2,
          total: 3,
        });
        await expectState(playlistId, { order: ['s:c', 's:a', 's:b'], snapshot: 'snap' });
      });

      it('empties only the Spotify songs when the Spotify playlist was emptied', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a', 'b']);
        await addOwn(owner, playlistId, own('x'));
        expect(await sync(owner, [])).toMatchObject({ added: 0, removed: 2, total: 1 });
        await expectState(playlistId, { order: ['own:yt-x'], snapshot: 'snap' });
      });

      it('closes gaps and corrects a wrong count left by older code', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a', 'b', 'c']);
        await db.playlistTrack.deleteMany({ where: { playlistId, position: 1 } });
        await sync(owner, ['a', 'c']);
        await expectState(playlistId, { order: ['s:a', 's:c'], snapshot: 'snap' });
      });

      it('refuses a playlist that mirrors another Spotify playlist, or none', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a', 'b'], { spotifyId: 'one' });
        const plain = await db.playlist.create({ data: { ownerId: owner, name: 'Plain' } });
        const before = await everything(owner);
        for (const id of [playlistId, plain.id]) {
          const wrong = { spotifyId: 'two', playlistId: id };
          await expect(sync(owner, ['z'], wrong)).rejects.toBeInstanceOf(NotFoundError);
          expect(
            await syncedPlaylistIfCurrent(db, { ownerId: owner, ...wrong, snapshotId: 'snap' }),
          ).toBeNull();
        }
        expect(await everything(owner)).toEqual(before);
      });

      it("never touches another owner's playlist", async () => {
        const [owner, other] = [await newUser(), await newUser()];
        const { playlistId } = await sync(owner, ['a', 'b']);
        const before = await everything(owner);
        await expect(sync(other, ['z'], { playlistId })).rejects.toBeInstanceOf(NotFoundError);
        expect(
          await syncedPlaylistIfCurrent(db, {
            ownerId: other,
            spotifyId: 'sp',
            playlistId,
            snapshotId: 'snap',
          }),
        ).toBeNull();
        await expect(removeByHand(other, playlistId, 'spotify:track:a')).rejects.toBeInstanceOf(
          NotFoundError,
        );
        await sync(other, ['z']);
        expect(await everything(owner)).toEqual(before);
        expect(await everything(other)).toHaveLength(1);
      });
    });

    describe('at the same time', () => {
      const ROUNDS = 15;

      it('makes one playlist from two first imports', async () => {
        const owner = await newUser();
        for (let round = 0; round < ROUNDS; round += 1) {
          const options = { spotifyId: `sp${String(round)}`, name: `Mix ${String(round)}` };
          const results = await Promise.all([
            sync(owner, range(60), options),
            sync(owner, range(60), options),
          ]);
          expect(results.map((result) => result.status).sort()).toEqual(['imported', 'up_to_date']);
          expect(results[0].playlistId).toBe(results[1].playlistId);
          expect(await db.playlist.count({ where: { ownerId: owner } })).toBe(round + 1);
          await expectState(results[0].playlistId, {
            order: range(60).map((id) => `s:${id}`),
            snapshot: 'snap',
          });
        }
      });

      it('applies two re-syncs once', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, range(60));
        await addOwn(owner, playlistId, own('x'));
        for (let round = 0; round < ROUNDS; round += 1) {
          const songs = [...range(20, `r${String(round)}-`), ...range(40).reverse()];
          const results = await Promise.all([
            sync(owner, songs, { playlistId }),
            sync(owner, songs, { playlistId }),
          ]);
          expect(results.map((result) => result.status).sort()).toEqual(['up_to_date', 'updated']);
          await expectState(playlistId, {
            order: [...songs.map((id) => `s:${id}`), 'own:yt-x'],
            snapshot: 'snap',
          });
        }
      });

      it('handles an import and a re-sync together', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, range(30));
        for (let round = 0; round < ROUNDS; round += 1) {
          const songs = [`r${String(round)}`, ...range(30)];
          const fresh = { spotifyId: `other${String(round)}`, name: `Other ${String(round)}` };
          // The import button and the sync button for one playlist, while
          // another playlist is imported for the first time.
          const [byImport, bySync, other] = await Promise.all([
            sync(owner, songs),
            sync(owner, songs, { playlistId }),
            sync(owner, range(30), fresh),
          ]);
          expect([byImport.status, bySync.status].sort()).toEqual(['up_to_date', 'updated']);
          expect([byImport.playlistId, bySync.playlistId]).toEqual([playlistId, playlistId]);
          expect(other.status).toBe('imported');
          await expectState(playlistId, { order: songs.map((id) => `s:${id}`), snapshot: 'snap' });
          await expectState(other.playlistId, {
            order: range(30).map((id) => `s:${id}`),
            snapshot: 'snap',
          });
        }
        expect(await db.playlist.count({ where: { ownerId: owner } })).toBe(ROUNDS + 1);
      });

      it('survives songs added and removed by hand during syncs', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, range(40));
        await addOwn(owner, playlistId, own('first'));
        const kept = ['yt-first'];

        for (let round = 0; round < 40; round += 1) {
          const songs =
            round % 2 === 0
              ? [...range(40), ...range(5, `r${String(round)}-`)]
              : range(40).reverse();
          const [one, two, three] = ['one', 'two', 'three'].map((part) =>
            own(`${part}-${String(round)}`),
          ) as [OwnSong, OwnSong, OwnSong];
          const leaving = kept[0] ?? '';
          await Promise.all([
            addOwn(owner, playlistId, one),
            sync(owner, songs, { playlistId, snapshotId: `round${String(round)}` }),
            removeByHand(owner, playlistId, leaving),
            addOwn(owner, playlistId, two),
            removeByHand(owner, playlistId, `spotify:track:s${String(round)}`),
            sync(owner, songs),
            addOwn(owner, playlistId, three),
          ]);

          // The songs of this round came in any order; the older ones kept theirs.
          const added = [one, two, three].map((entry) => entry.identifier);
          kept.shift();
          const ownNow = (await soundRows(playlistId))
            .filter((row) => !row.fromSpotify)
            .map((row) => row.identifier);
          expect(ownNow.slice(0, kept.length)).toEqual(kept);
          expect(ownNow.slice(kept.length).sort()).toEqual([...added].sort());
          kept.splice(0, kept.length, ...ownNow);

          // Whatever the order was, one more sync ends in the one right state.
          await sync(owner, songs, { playlistId, snapshotId: 'settled' });
          await expectState(playlistId, {
            order: [...songs.map((id) => `s:${id}`), ...kept.map((id) => `own:${id}`)],
            snapshot: 'settled',
          });
        }
      });

      it('reports a playlist deleted while its re-sync waited', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a', 'b']);
        const result = await deletedUnder(playlistId, () => sync(owner, ['a'], { playlistId }));
        expect(result).toMatchObject({ status: 'rejected', reason: expect.any(NotFoundError) });
        expect(await everything(owner)).toEqual([]);
        expect(await db.playlistTrack.count({ where: { playlistId } })).toBe(0);
      });

      it('imports afresh when the copy was deleted while the import waited', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a', 'b']);
        const result = await deletedUnder(playlistId, () => sync(owner, ['a', 'c']));
        if (result.status === 'rejected') throw result.reason;
        expect(result.value).toMatchObject({ status: 'imported', added: 2 });
        expect(result.value.playlistId).not.toBe(playlistId);
        expect(await everything(owner)).toHaveLength(1);
        await expectState(result.value.playlistId, { order: ['s:a', 's:c'], snapshot: 'snap' });
      });

      it('reports a playlist deleted while an edit waited', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a']);
        const result = await deletedUnder(playlistId, () => addOwn(owner, playlistId, own('x')));
        expect(result).toMatchObject({ status: 'rejected', reason: expect.any(NotFoundError) });
        expect(await db.playlistTrack.count({ where: { playlistId } })).toBe(0);
      });
    });

    describe('on failure', () => {
      it('gives up on a lock held too long, having written nothing', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a', 'b']);
        const before = await everything(owner);
        const started = Date.now();
        await db.$transaction(
          async (tx) => {
            await tx.$queryRaw`SELECT id FROM playlists WHERE id = ${playlistId} FOR UPDATE`;
            const waiting = await Promise.allSettled([
              sync(owner, ['c'], { playlistId }),
              addOwn(owner, playlistId, own('x')),
              syncedPlaylistIfCurrent(db, {
                ownerId: owner,
                spotifyId: 'sp',
                snapshotId: 'snap',
              }),
            ]);
            for (const result of waiting) {
              expect(result).toMatchObject({
                status: 'rejected',
                reason: expect.any(ConflictError),
              });
              expect(result).toHaveProperty(
                'reason.message',
                'This playlist is being synced. Try again in a moment.',
              );
            }
          },
          { timeout: 30_000 },
        );
        expect(Date.now() - started).toBeLessThan(15_000);
        expect(await everything(owner)).toEqual(before);
        await sync(owner, ['c']);
        await expectState(playlistId, { order: ['s:c'], snapshot: 'snap' });
      });

      it('says "try again" when both locks of a sync are slow', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a', 'b']);
        const before = await everything(owner);
        await db.$transaction(
          async (row) => {
            await row.$queryRaw`SELECT id FROM playlists WHERE id = ${playlistId} FOR UPDATE`;
            // The first waits for the row while the second waits for the first.
            const first = sync(owner, ['c'], { playlistId });
            const second = sync(owner, ['d'], { playlistId });
            for (const result of await Promise.allSettled([first, second])) {
              expect(result).toHaveProperty(
                'reason.message',
                'This playlist is being synced. Try again in a moment.',
              );
            }
          },
          { timeout: 30_000 },
        );
        expect(await everything(owner)).toEqual(before);
      });

      it('leaves every row as it was when the last write is refused', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, range(30));
        await addOwn(owner, playlistId, own('x'));
        await db.playlist.update({ where: { id: playlistId }, data: { spotifySnapshotId: 'old' } });
        await backdate(playlistId);
        const before = await everything(owner);

        const writes: string[] = [];
        let watching = true;
        db.$on('query', ({ query }) => {
          const write = /^\s*(DELETE|UPDATE|INSERT)\b/u.exec(query)?.[1];
          if (watching && write !== undefined) writes.push(write);
        });
        // Postgres refuses a NUL in text. Songs are inserted after the deletes
        // and the moves, so both have already run by then.
        const bad = song('bad', { title: 'Broken \u0000 title' });
        await expect(sync(owner, ['new', ...range(20).reverse(), bad])).rejects.toThrow();
        watching = false;
        expect(writes).toEqual(['DELETE', 'UPDATE', 'UPDATE', 'INSERT']);
        expect(await everything(owner)).toEqual(before);

        // Nothing is left locked, and the next sync works.
        await sync(owner, ['a']);
        await expectState(playlistId, { order: ['s:a', 'own:yt-x'], snapshot: 'snap' });
      });

      it('leaves nothing behind when a first import fails', async () => {
        const owner = await newUser();
        await expect(sync(owner, ['a', song('bad', { title: '\u0000' })])).rejects.toThrow();
        expect(await everything(owner)).toEqual([]);
      });

      it('undoes an edit that fails, and keeps the snapshot', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a', 'b', 'c']);
        const before = await everything(owner);
        await expect(
          editPlaylistTracks(db, { playlistId, ownerId: owner }, async (tx) => {
            await tx.playlistTrack.deleteMany({ where: { playlistId, position: 0 } });
            await closePlaylistGap(tx, playlistId, 0);
            throw new Error('stopped');
          }),
        ).rejects.toThrow('stopped');
        expect(await everything(owner)).toEqual(before);
      });
    });

    describe('the limits', () => {
      const names = (result: PlaylistSyncResult) =>
        result.skipped.map((entry) => [entry.title, entry.artist, entry.reason]);
      const full = (id: string) => [`Song ${id}`, 'Artist', 'playlist_full'];

      it('fills a first import up to the limit and names the rest', async () => {
        const owner = await newUser();
        const all = range(MAX + 3);
        const result = await sync(owner, all);
        expect(result).toMatchObject({ status: 'imported', added: MAX, total: MAX });
        expect(names(result)).toEqual(all.slice(MAX).map(full));
        await expectState(result.playlistId, {
          order: all.slice(0, MAX).map((id) => `s:${id}`),
          snapshot: 'snap',
        });
      });

      it('drops no saved song for new ones in a full playlist', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, range(MAX));
        const before = await readRows(playlistId);
        await backdate(playlistId);
        const result = await sync(owner, [...range(3, 'n'), ...range(MAX)]);
        expect(result).toMatchObject({ status: 'up_to_date', added: 0, removed: 0, total: MAX });
        expect(names(result)).toEqual(range(3, 'n').map(full));
        const after = await expectState(playlistId, {
          order: range(MAX).map((id) => `s:${id}`),
          snapshot: 'snap',
          touched: false,
        });
        expect(after).toEqual(before);
      });

      it('gives new songs only the room that own songs and saved ones leave', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, range(MAX - 10));
        for (const name of range(10, 'o')) await addOwn(owner, playlistId, own(name));
        // Two saved songs left Spotify, so two of the five new ones fit.
        const still = range(MAX - 10).slice(2);
        const result = await sync(owner, [
          'n0',
          ...still.slice(0, 5),
          'n1',
          'n2',
          ...still.slice(5),
        ]);
        expect(result).toMatchObject({ added: 2, removed: 2, total: MAX });
        expect(names(result)).toEqual([full('n2')]);
        await expectState(playlistId, {
          order: [
            's:n0',
            ...still.slice(0, 5).map((id) => `s:${id}`),
            's:n1',
            ...still.slice(5).map((id) => `s:${id}`),
            ...range(10, 'o').map((name) => `own:yt-${name}`),
          ],
          snapshot: 'snap',
        });
      });

      it('adds nothing to a playlist full of own songs', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, []);
        await db.playlistTrack.createMany({
          data: range(MAX, 'o').map((name, position) => ({
            playlistId,
            position,
            encoded: 'audio',
            ...own(name),
            author: 'Artist',
            durationMs: 1,
            source: 'YOUTUBE' as const,
          })),
        });
        await db.playlist.update({ where: { id: playlistId }, data: { trackCount: MAX } });
        const before = await readRows(playlistId);
        // One of them is on Spotify as well: it moves, the new one has no room.
        const result = await sync(owner, [song('own7', { title: 'Own o7' }), 'new']);
        expect(result).toMatchObject({ added: 0, removed: 0, total: MAX });
        expect(names(result)).toEqual([full('new')]);
        const after = await expectState(playlistId, {
          order: ['o7', ...range(MAX, 'o').filter((name) => name !== 'o7')].map(
            (name) => `own:yt-${name}`,
          ),
          snapshot: 'snap',
        });
        expect(after.map((row) => row.id).sort()).toEqual(before.map((row) => row.id).sort());
      });

      it('refuses a new playlist over the limit but still re-syncs a saved one', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a']);
        await db.playlist.createMany({
          data: range(LIMITS.PLAYLIST_MAX_PER_USER - 1, 'list').map((name) => ({
            ownerId: owner,
            name,
          })),
        });
        await expect(sync(owner, ['a'], { spotifyId: 'one-more' })).rejects.toBeInstanceOf(
          ConflictError,
        );
        expect(await db.playlist.count({ where: { ownerId: owner } })).toBe(
          LIMITS.PLAYLIST_MAX_PER_USER,
        );
        await sync(owner, ['b']);
        await expectState(playlistId, { order: ['s:b'], snapshot: 'snap' });
      });
    });

    describe('an incomplete read', () => {
      it('deletes nothing and clears the snapshot', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a', 'b', 'c']);
        await addOwn(owner, playlistId, own('x'));
        const partial = listOf(['c', 'n'], { complete: false, notRead: 2 });
        expect(await sync(owner, partial)).toMatchObject({
          status: 'updated',
          added: 1,
          removed: 0,
          total: 5,
          notRead: 2,
        });
        const order = ['s:c', 's:n', 's:a', 's:b', 'own:yt-x'];
        await expectState(playlistId, { order, snapshot: null });

        // The same again changes nothing, and still leaves no snapshot.
        await backdate(playlistId);
        expect(await sync(owner, partial)).toMatchObject({ status: 'up_to_date' });
        await expectState(playlistId, { order, snapshot: null, touched: false });
      });

      it('keeps songs beyond the limit of a full playlist', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, range(MAX));
        const result = await sync(owner, listOf(['n', 's9'], { complete: false }));
        expect(result).toMatchObject({ added: 0, removed: 0, total: MAX });
        expect(result.skipped).toHaveLength(1);
        await expectState(playlistId, {
          order: ['s9', ...range(MAX).filter((id) => id !== 's9')].map((id) => `s:${id}`),
          snapshot: null,
        });
      });

      it('is recognised by the reader, whose answer then removes nothing', async () => {
        const owner = await newUser();
        const entry = (id: string) => ({
          item: { id, name: `Song ${id}`, duration_ms: 1, artists: [{ name: 'Artist' }] },
        });
        const page = (ids: string[], total: number, next: string | null) => ({
          items: ids.map(entry),
          total,
          next,
        });
        const read = (...pages: object[]) => {
          const waiting = [...pages];
          return readSpotifySongs(() => Promise.resolve(waiting.shift()), 'sp');
        };
        const all = range(60);
        const whole = await read(
          page(all.slice(0, 50), 60, 'https://api.spotify.com/v1/2'),
          page(all.slice(50), 60, null),
        );
        expect(whole).toMatchObject({ complete: true, notRead: 0 });
        const { playlistId } = await sync(owner, whole);

        // Page two never came; then a song left Spotify between the two pages.
        const short = await read(page(all.slice(0, 50), 60, null));
        const shifted = await read(
          page(all.slice(0, 50), 60, 'https://api.spotify.com/v1/2'),
          page(all.slice(51), 59, null),
        );
        for (const partial of [short, shifted]) {
          expect(partial.complete).toBe(false);
          expect(await sync(owner, partial)).toMatchObject({ removed: 0, total: 60 });
          expect((await soundRows(playlistId)).map((row) => row.title).sort()).toEqual(
            all.map((id) => `Song ${id}`).sort(),
          );
          expect((await readPlaylist(playlistId)).spotifySnapshotId).toBeNull();
        }
        await expect(read({ items: [], total: 60, next: null })).rejects.toThrow('no songs');
      });
    });

    it('deletes nothing while Spotify sends an entry as null or without an id', async () => {
      const owner = await newUser();
      const entry = (id: string | null, name: string) => ({
        item: { id, name, duration_ms: 1, artists: [{ name: 'Artist' }] },
      });
      const read = (items: object[]) =>
        readSpotifySongs(() => Promise.resolve({ items, total: items.length, next: null }), 'sp');
      const whole = [entry('a', 'Song a'), entry('b', 'Song b'), entry('c', 'Song c')];
      const { playlistId } = await sync(owner, await read(whole));
      await addOwn(owner, playlistId, own('x'));
      const ids = (await readRows(playlistId)).map((row) => row.id).sort();

      for (const gone of [{ item: null }, { track: null }, entry(null, 'Song b')]) {
        const result = await sync(owner, await read([entry('a', 'Song a'), gone, whole[2] ?? {}]));
        expect(result).toMatchObject({ added: 0, removed: 0, total: 4 });
        expect(result.skipped.map((skipped) => skipped.reason)).toEqual(['unavailable']);
        const rows = await expectState(playlistId, {
          order: ['s:a', 's:c', 's:b', 'own:yt-x'],
          snapshot: null,
        });
        expect(rows.map((row) => row.id).sort()).toEqual(ids);
      }

      await sync(owner, await read(whole));
      await expectState(playlistId, { order: ['s:a', 's:b', 's:c', 'own:yt-x'], snapshot: 'snap' });
    });

    describe('an unchanged playlist', () => {
      it('keeps updatedAt and moves syncedAt', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a', 'b']);
        await addOwn(owner, playlistId, own('x'));
        await sync(owner, ['a', 'b']);
        await backdate(playlistId);
        expect(await sync(owner, ['a', 'b'], { snapshotId: 'later' })).toEqual({
          playlistId,
          name: 'Mix',
          status: 'up_to_date',
          added: 0,
          removed: 0,
          total: 3,
          skipped: [],
          notRead: 0,
        });
        await expectState(playlistId, {
          order: ['s:a', 's:b', 'own:yt-x'],
          snapshot: 'later',
          touched: false,
        });
      });

      it('is recognised by its snapshot until somebody edits it', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a', 'b']);
        const check = (snapshotId: string | null, id?: string) =>
          syncedPlaylistIfCurrent(db, {
            ownerId: owner,
            spotifyId: 'sp',
            snapshotId,
            ...(id === undefined ? {} : { playlistId: id }),
          });
        const current = {
          playlistId,
          name: 'Mix',
          status: 'up_to_date',
          added: 0,
          removed: 0,
          total: 2,
          skipped: [],
          notRead: 0,
        };
        for (const id of [undefined, playlistId]) {
          await backdate(playlistId);
          expect(await check('snap', id)).toEqual(current);
          await expectState(playlistId, {
            order: ['s:a', 's:b'],
            snapshot: 'snap',
            touched: false,
          });
        }

        await backdate(playlistId);
        expect(await check('other')).toBeNull();
        expect(await check(null)).toBeNull();
        expect(await readPlaylist(playlistId)).toMatchObject({
          syncedAt: LONG_AGO,
          updatedAt: LONG_AGO,
        });

        await removeByHand(owner, playlistId, 'spotify:track:a');
        expect((await readPlaylist(playlistId)).spotifySnapshotId).toBeNull();
        expect(await check('snap')).toBeNull();
        expect(await check(null)).toBeNull();
        expect(await sync(owner, ['a', 'b'])).toMatchObject({ added: 1, removed: 0 });
        await expectState(playlistId, { order: ['s:a', 's:b'], snapshot: 'snap' });
        expect(await check('snap')).toEqual(current);
      });
    });

    describe('the name of a new playlist', () => {
      it('steps aside for names in use, inside the length limit', async () => {
        const owner = await newUser();
        const long = 'n'.repeat(NAME_MAX);
        const emoji = `${'e'.repeat(NAME_MAX - 1)}🎵`;
        const cases: [string, string][] = [
          ['Mix', 'Mix'],
          [' Mix ', 'Mix (Spotify)'],
          ['Mix', 'Mix (Spotify 2)'],
          [long, long],
          [long, `${'n'.repeat(NAME_MAX - 10)} (Spotify)`],
          [long, `${'n'.repeat(NAME_MAX - 12)} (Spotify 2)`],
          [`${long}more`, `${'n'.repeat(NAME_MAX - 12)} (Spotify 3)`],
          [emoji, 'e'.repeat(NAME_MAX - 1)],
          ['   ', 'Spotify playlist'],
          ['', 'Spotify playlist (Spotify)'],
        ];
        for (const [index, [name, expected]] of cases.entries()) {
          const result = await sync(owner, ['a'], { spotifyId: `sp${String(index)}`, name });
          expect(result).toMatchObject({ status: 'imported', name: expected });
          expect((await readPlaylist(result.playlistId)).name).toBe(expected);
          expect(expected.length).toBeLessThanOrEqual(NAME_MAX);
          await expectState(result.playlistId, { order: ['s:a'], snapshot: 'snap' });
        }
      });

      it('keeps the name its owner gave it on a re-sync', async () => {
        const owner = await newUser();
        const { playlistId } = await sync(owner, ['a']);
        await db.playlist.update({ where: { id: playlistId }, data: { name: 'Renamed' } });
        expect(await sync(owner, ['a', 'b'])).toMatchObject({ playlistId, name: 'Renamed' });
        expect((await readPlaylist(playlistId)).name).toBe('Renamed');
      });

      it('asks to try again when two imports race for one name', async () => {
        const owner = await newUser();
        for (let round = 0; round < 10; round += 1) {
          const results = await Promise.allSettled(
            ['x', 'y'].map((part) =>
              sync(owner, ['a'], {
                spotifyId: `${part}${String(round)}`,
                name: `Same ${String(round)}`,
              }),
            ),
          );
          const saved = results.filter((result) => result.status === 'fulfilled');
          expect(saved.length).toBeGreaterThan(0);
          for (const result of results) {
            if (result.status === 'rejected') expect(result.reason).toBeInstanceOf(ConflictError);
            else await soundRows(result.value.playlistId);
          }
          expect(
            await db.playlist.count({
              where: { ownerId: owner, name: { startsWith: `Same ${String(round)}` } },
            }),
          ).toBe(saved.length);
        }
      });
    });
  },
);
