// @vitest-environment node
/** Which server the analytics page shows. */
import { ForbiddenError, NotFoundError } from '@discord-music/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { getAnalyticsPage } from './analytics';
import { clearUserCache } from './user-cache';

const mocks = vi.hoisted(() => ({
  servers: [] as { discordId: string; botPresent: boolean }[],
  plays: [] as { discordId: string; plays: number }[],
  lastViewed: null as string | null,
  requireManagedGuild: vi.fn(),
}));

vi.mock('@/lib/authz', () => ({ requireManagedGuild: mocks.requireManagedGuild }));
vi.mock('@/lib/services/guilds', () => ({ listServers: () => Promise.resolve(mocks.servers) }));
vi.mock('@/lib/services/covers', () => ({ coversByUri: () => Promise.resolve(() => null) }));
vi.mock('@/lib/redis', () => ({
  getReadyRedis: () =>
    Promise.resolve({
      get: () => Promise.resolve(mocks.lastViewed),
      set: () => Promise.resolve('OK'),
    }),
}));
vi.mock('@/lib/logger', () => ({ getLogger: () => ({ warn: vi.fn() }) }));
vi.mock('@/lib/db', () => ({
  getDb: () => ({
    $queryRaw: (query: { sql: string }) =>
      Promise.resolve(query.sql.includes('FROM guilds') ? mocks.plays : []),
    songHistory: {
      count: () => Promise.resolve(0),
      groupBy: () => Promise.resolve([]),
      findMany: () => Promise.resolve([]),
    },
  }),
}));

const present = (discordId: string) => ({ discordId, botPresent: true });
const chosen = async (guild?: string) => {
  const page = await getAnalyticsPage('u', { guild });
  return [page.selectedId, page.analytics === null ? null : 'figures'];
};

beforeEach(() => {
  clearUserCache('u');
  mocks.servers = [present('a'), present('b'), present('c'), { discordId: 'x', botPresent: false }];
  mocks.plays = [{ discordId: 'c', plays: 5 }];
  mocks.lastViewed = null;
  mocks.requireManagedGuild
    .mockReset()
    .mockImplementation((_user, id: string) => Promise.resolve({ guild: { id } }));
});

describe('getAnalyticsPage', () => {
  it('takes the asked server, then the last viewed, the busiest, the first', async () => {
    mocks.lastViewed = 'b';
    await expect(chosen('a')).resolves.toEqual(['a', 'figures']);
    await expect(chosen()).resolves.toEqual(['b', 'figures']);
    await expect(chosen('x')).resolves.toEqual(['b', 'figures']);
    mocks.lastViewed = null;
    await expect(chosen()).resolves.toEqual(['c', 'figures']);
    clearUserCache('u');
    mocks.plays = [];
    await expect(chosen()).resolves.toEqual(['a', 'figures']);
  });

  it('lists only servers the bot is in, with 30 days by default', async () => {
    const page = await getAnalyticsPage('u');
    expect(page.servers.map((server) => server.discordId)).toEqual(['a', 'b', 'c']);
    expect(page).toMatchObject({ days: 30, analytics: { days: 30 } });
  });

  it('shows nothing with no server', async () => {
    mocks.servers = [];
    await expect(chosen('a')).resolves.toEqual([null, null]);
  });

  it.each([new ForbiddenError('No.'), new NotFoundError('Gone.')])(
    'falls back from an asked server that is not manageable',
    async (error) => {
      mocks.lastViewed = 'b';
      mocks.requireManagedGuild.mockImplementation((_user, id: string) =>
        id === 'b' ? Promise.reject(error) : Promise.resolve({ guild: { id } }),
      );
      await expect(chosen('b')).resolves.toEqual(['c', 'figures']);
      // The default choice itself being refused leaves the figures empty.
      await expect(chosen()).resolves.toEqual(['b', null]);
    },
  );

  it('passes other errors on', async () => {
    mocks.requireManagedGuild.mockRejectedValue(new Error('Discord down'));
    await expect(getAnalyticsPage('u', { guild: 'a' })).rejects.toThrow('Discord down');
    await expect(getAnalyticsPage('u')).rejects.toThrow('Discord down');
  });
});
