/**
 * The per-user caps against a real Postgres, because row locks are what is
 * under test. Use only a disposable database with the migrations applied:
 *
 *   CAPS_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run song-caps
 */
import { PrismaClient } from '@discord-music/database';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { QueuedTrack } from '../music/track.js';
import { DISLIKES_MAX_PER_USER, DislikesService } from './dislikes-service.js';
import { FAVORITES_MAX_PER_USER, FavoritesService } from './favorites-service.js';

const url = process.env.CAPS_TEST_DATABASE_URL;

describe.runIf(url !== undefined)('song caps against PostgreSQL', () => {
  const pooled = new URL(url ?? 'postgresql://test:test@127.0.0.1:1/caps');
  pooled.searchParams.set('connection_limit', '8');
  const db = new PrismaClient({ datasourceUrl: pooled.href });
  const run = `caps-${String(Date.now())}`;
  const songs = (count: number) => Array.from({ length: count }, (_, index) => String(index));
  const newUser = (id: string) =>
    db.user.create({ data: { id: `${run}-${id}`, discordId: `${run}-${id}`, username: 'Ada' } });
  const added = (results: readonly PromiseSettledResult<boolean>[]) =>
    results.filter((result) => result.status === 'fulfilled' && result.value).length;

  // Open the connections first: on a cold pool the adds run one after another
  // and the race under test never happens.
  beforeAll(async () => {
    await Promise.all(songs(8).map(() => db.$queryRaw`SELECT 1 FROM pg_sleep(0.2)`));
  });

  afterAll(async () => {
    await db.user.deleteMany({ where: { id: { startsWith: run } } });
    await db.$disconnect();
  });

  it('stops dislikes at the cap when many arrive at once', async () => {
    const { id: userId, discordId } = await newUser('d');
    await db.dislikedTrack.createMany({
      data: songs(DISLIKES_MAX_PER_USER - 1).map((n) => ({
        userId,
        trackKey: `old-${n}`,
        title: n,
        author: 'A',
        source: 'button',
      })),
    });
    const service = new DislikesService(db);
    const results = await Promise.allSettled(
      songs(8).map((n) =>
        service.add(discordId, 'Ada', { title: n, author: 'B', trackKey: `new-${n}` }, 'button'),
      ),
    );
    expect(added(results)).toBe(1);
    expect(await db.dislikedTrack.count({ where: { userId } })).toBe(DISLIKES_MAX_PER_USER);
  });

  it('stops favorites at the cap when many arrive at once', async () => {
    const { id: userId, discordId } = await newUser('f');
    const song = (identifier: string) => ({
      identifier,
      title: identifier,
      author: 'A',
      durationMs: 1000,
      uri: 'https://example.com/song',
      artworkUrl: null,
    });
    await db.favoriteTrack.createMany({
      data: songs(FAVORITES_MAX_PER_USER - 1).map((n) => ({
        ...song(`old-${n}`),
        userId,
        source: 'YOUTUBE' as const,
      })),
    });
    const service = new FavoritesService(db);
    const results = await Promise.allSettled(
      songs(8).map((n) =>
        service.add(discordId, 'Ada', {
          ...song(`new-${n}`),
          source: 'youtube',
        } as unknown as QueuedTrack),
      ),
    );
    expect(added(results)).toBe(1);
    expect(await db.favoriteTrack.count({ where: { userId } })).toBe(FAVORITES_MAX_PER_USER);
  });

  it('adds one song once when it is pressed several times at once', async () => {
    const { discordId } = await newUser('twice');
    const service = new DislikesService(db);
    const results = await Promise.allSettled(
      songs(5).map(() => service.add(discordId, 'Ada', { title: 'S', author: 'B' }, 'button')),
    );
    expect(results.every((result) => result.status === 'fulfilled')).toBe(true);
    expect(added(results)).toBe(1);
  });
});
