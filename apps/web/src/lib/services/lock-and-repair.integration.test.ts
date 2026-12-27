// @vitest-environment node
/**
 * The per-user lock and scripts/repair-spotify-sync.sql against a real Postgres.
 * Use only a dedicated disposable database with the migrations applied:
 *
 *   SYNC_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run lock-and-repair
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { PrismaClient, withUserLock, type Prisma } from '@discord-music/database';
import { ConflictError, NotFoundError } from '@discord-music/shared';
import { afterAll, describe, expect, it } from 'vitest';

const url = process.env.SYNC_TEST_DATABASE_URL;

/** The script's statements, without its own BEGIN and COMMIT. */
function repairStatements(): string[] {
  const file = resolve(import.meta.dirname, '../../../../../scripts/repair-spotify-sync.sql');
  return readFileSync(file, 'utf8')
    .replace(/^--.*$/gmu, '')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => !['', 'BEGIN', 'COMMIT'].includes(statement));
}

interface Song {
  readonly id: string;
  readonly playlist?: 'synced' | 'plain';
  readonly source?: string;
  readonly encoded?: string;
  readonly identifier?: string;
  readonly uri?: string | null;
}

describe.runIf(url !== undefined)('on PostgreSQL', { timeout: 60_000 }, () => {
  const target = new URL(url ?? 'postgresql://test:test@127.0.0.1:1/sync_test');
  target.searchParams.set('connection_limit', '8');
  const db = new PrismaClient({ datasourceUrl: target.href });
  const run = `lock-${String(Date.now())}`;
  const users: string[] = [];

  afterAll(async () => {
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.$disconnect();
  });

  async function newUser(): Promise<string> {
    const id = `${run}-${String(users.length)}`;
    await db.user.create({ data: { id, discordId: id, username: 'listener' } });
    users.push(id);
    return id;
  }

  /** Hold the user's row while `work` runs. */
  const whileLocked = <T>(userId: string, work: () => Promise<T>): Promise<T> =>
    db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
        return work();
      },
      { timeout: 40_000 },
    );

  describe('withUserLock', () => {
    it('returns what the callback returns', async () => {
      const userId = await newUser();
      await expect(withUserLock(db, userId, () => Promise.resolve(7))).resolves.toBe(7);
    });

    it('passes the callback errors through unchanged and writes nothing', async () => {
      const userId = await newUser();
      const failure = new NotFoundError('gone');
      const caught = withUserLock(db, userId, async (tx) => {
        await tx.playlist.create({ data: { ownerId: userId, name: 'undone' } });
        throw failure;
      });
      await expect(caught).rejects.toBe(failure);
      expect(await db.playlist.count({ where: { ownerId: userId } })).toBe(0);
    });

    it('runs the calls of one user one at a time', async () => {
      const userId = await newUser();
      const add = () =>
        withUserLock(db, userId, async (tx) => {
          const count = await tx.playlist.count({ where: { ownerId: userId } });
          await tx.playlist.create({ data: { ownerId: userId, name: `n${String(count)}` } });
          return count;
        });
      expect((await Promise.all([add(), add(), add()])).sort()).toEqual([0, 1, 2]);
    });

    it('turns a long wait for the lock into a conflict, for every waiter', async () => {
      const userId = await newUser();
      let ran = 0;
      const started = Date.now();
      const results = await whileLocked(userId, () =>
        Promise.allSettled(
          [1, 2].map(() => withUserLock(db, userId, () => Promise.resolve((ran += 1)))),
        ),
      );
      for (const result of results) {
        expect(result).toMatchObject({ status: 'rejected', reason: expect.any(ConflictError) });
        expect((result as PromiseRejectedResult).reason).toHaveProperty(
          'message',
          'Another change of yours is still being saved. Try again in a moment.',
        );
      }
      expect(ran).toBe(0);
      expect(Date.now() - started).toBeLessThan(12_000);
    });
  });

  describe('scripts/repair-spotify-sync.sql', () => {
    class Undo extends Error {}

    /**
     * Run against copies of the two tables in a schema of their own, inside a
     * transaction that is rolled back: the script changes every row it sees.
     */
    async function onCopies(check: (tx: Prisma.TransactionClient) => Promise<void>) {
      const schema = `repair_${String(Date.now())}`;
      const done = db.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`CREATE SCHEMA ${schema}`);
          for (const table of ['playlists', 'playlist_tracks']) {
            await tx.$executeRawUnsafe(
              `CREATE TABLE ${schema}.${table} (LIKE public.${table} INCLUDING ALL)`,
            );
          }
          await tx.$executeRawUnsafe(`SET LOCAL search_path = ${schema}, public`);
          await check(tx);
          throw new Undo();
        },
        { timeout: 30_000 },
      );
      await expect(done).rejects.toBeInstanceOf(Undo);
    }

    async function seed(tx: Prisma.TransactionClient, songs: readonly Song[]) {
      await tx.$executeRaw`INSERT INTO playlists (id, "ownerId", name, "spotifyId", "spotifySnapshotId", "updatedAt")
        VALUES ('synced', 'u', 'a', 'sp', 'new-snapshot', now()), ('plain', 'u', 'b', NULL, NULL, now())`;
      for (const [position, song] of songs.entries()) {
        const identifier = song.identifier ?? `spotify:track:${song.id}`;
        const uri = song.uri === undefined ? `https://open.spotify.com/track/${song.id}` : song.uri;
        await tx.$executeRaw`INSERT INTO playlist_tracks (id, "playlistId", position, encoded, identifier, title, author, "durationMs", uri, source)
          VALUES (${song.id}, ${song.playlist ?? 'synced'}, ${position}, ${song.encoded ?? ''}, ${identifier}, 't', 'a', 1, ${uri}, ${song.source ?? 'SPOTIFY'}::music_source)`;
      }
    }

    /** The two counts the script prints. */
    async function repair(tx: Prisma.TransactionClient): Promise<Record<string, number>> {
      const printed: Record<string, number> = {};
      for (const statement of repairStatements()) {
        if (statement.startsWith('WITH')) {
          const [row] = await tx.$queryRawUnsafe<Record<string, number>[]>(statement);
          Object.assign(printed, row);
        } else {
          await tx.$executeRawUnsafe(statement);
        }
      }
      return printed;
    }

    const marked = async (tx: Prisma.TransactionClient) =>
      (
        await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM playlist_tracks WHERE "fromSpotify" ORDER BY id`
      ).map((row) => row.id);

    it('marks what an old sync wrote and nothing added by hand, and clears snapshots', async () => {
      await onCopies(async (tx) => {
        await seed(tx, [
          { id: 'synced1' },
          { id: 'synced2', uri: null },
          // A pending bot track has its uri as identifier, or "author - title".
          {
            id: 'byUri',
            identifier: 'spotify:track:abc',
            uri: 'spotify:track:abc',
          },
          { id: 'byName', identifier: 'spotify:track:Band - Song', uri: null },
          { id: 'byLink', identifier: 'https://open.spotify.com/track/x' },
          { id: 'resolved', encoded: 'audio' },
          { id: 'youtube', source: 'YOUTUBE' },
          { id: 'imported', playlist: 'plain' },
        ]);
        expect(await repair(tx)).toEqual({ songs_marked_from_spotify: 2, snapshots_cleared: 1 });
        expect(await marked(tx)).toEqual(['synced1', 'synced2']);

        expect(await repair(tx)).toEqual({ songs_marked_from_spotify: 0, snapshots_cleared: 0 });
        expect(await marked(tx)).toEqual(['synced1', 'synced2']);
      });
    });
  });
});
