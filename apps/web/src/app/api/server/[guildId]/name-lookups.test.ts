// @vitest-environment node
/** The role and member routes, through the real permission check. */
import { UnauthenticatedError } from '@discord-music/shared';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const MANAGED = '300000000000000000';
const MEMBER_ONLY = '300000000000000001';
const BOT_ABSENT = '300000000000000002';
const UNKNOWN = '300000000000000009';
const TOKEN = 'bot-token-that-must-never-leak';

const mocks = vi.hoisted(() => ({
  requireUser: vi.fn(),
  guildRow: vi.fn(),
  redis: vi.fn(),
  logged: [] as unknown[],
}));

vi.mock('@/lib/auth/session', () => ({ requireUser: mocks.requireUser }));
vi.mock('@/lib/rate-limit', () => ({
  enforceRateLimit: () => Promise.resolve(),
  RATE_LIMITS: { read: {} },
}));
vi.mock('@/lib/env', () => ({
  getEnv: () => ({ BOT_TOKEN: 'bot-token-that-must-never-leak' }),
}));
vi.mock('@/lib/logger', () => {
  const log = (...args: unknown[]) => mocks.logged.push(args);
  return { getLogger: () => ({ warn: log, debug: log, info: log, error: log }) };
});
vi.mock('@/lib/db', () => ({ getDb: () => ({ guild: { findUnique: mocks.guildRow } }) }));
vi.mock('@/lib/redis', () => ({ getReadyRedis: mocks.redis, getRedis: () => undefined }));
// A member of MEMBER_ONLY, but without Manage Server there, so it is not listed.
vi.mock('@/lib/discord/api', () => ({
  fetchManageableGuilds: () => Promise.resolve([{ id: MANAGED }, { id: BOT_ABSENT }]),
}));

const { GET: roles } = await import('./roles/route');
const { GET: members } = await import('./members/route');

const fetchMock = vi.fn<() => Promise<Response>>();

function call(
  route: typeof roles,
  guildId: string,
  search = '',
): Promise<Awaited<ReturnType<typeof roles>>> {
  return route(new NextRequest(`http://test.local/api${search}`), {
    params: Promise.resolve({ guildId }),
  });
}

beforeEach(() => {
  mocks.logged.length = 0;
  mocks.requireUser.mockReset().mockResolvedValue({ id: 'user' });
  mocks.redis.mockReset().mockResolvedValue(undefined);
  mocks.guildRow
    .mockReset()
    .mockImplementation(({ where }: { where: { discordId: string } }) =>
      Promise.resolve({ isActive: where.discordId === MANAGED }),
    );
  fetchMock.mockReset().mockImplementation(() => Promise.resolve(new Response('[]')));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const routes: [string, typeof roles, string][] = [
  ['roles', roles, ''],
  ['members', members, '?q=ann'],
];

describe.each(routes)('GET /api/server/:guildId/%s', (_name, route, search) => {
  const untouched = () => {
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.redis).not.toHaveBeenCalled();
  };

  it('401s when signed out', async () => {
    mocks.requireUser.mockRejectedValue(new UnauthenticatedError());
    expect((await call(route, MANAGED, search)).status).toBe(401);
    expect(mocks.guildRow).not.toHaveBeenCalled();
    untouched();
  });

  it.each([MEMBER_ONLY, UNKNOWN])('403s for %s without looking anything up', async (guildId) => {
    expect((await call(route, guildId, search)).status).toBe(403);
    expect(mocks.guildRow).not.toHaveBeenCalled();
    untouched();
  });

  it('404s when the bot is not in the server', async () => {
    expect((await call(route, BOT_ABSENT, search)).status).toBe(404);
    untouched();
  });

  it('answers a manager, privately', async () => {
    const response = await call(route, MANAGED, search);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('private, no-store');
    await expect(response.json()).resolves.toEqual({ success: true, data: [] });
  });

  it('passes a rate limit on, without the token', async () => {
    fetchMock.mockResolvedValue(
      new Response(TOKEN, { status: 429, headers: { 'Retry-After': '1' } }),
    );
    // Its own search, so nothing is shared with the other cases.
    const response = await call(route, MANAGED, search);
    expect(response.status).toBe(429);
    expect(response.headers.get('Retry-After')).toBe('1');
    expect((await response.text()) + JSON.stringify(mocks.logged)).not.toContain(TOKEN);
  });
});

describe('the member search text', () => {
  it.each(['', '?q=', '?q=%20%20', `?q=${'a'.repeat(33)}`])('400s for "%s"', async (search) => {
    expect((await call(members, MANAGED, search)).status).toBe(400);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(mocks.redis).not.toHaveBeenCalled();
  });

  it('is not judged before the permission check', async () => {
    expect((await call(members, UNKNOWN, '?q=')).status).toBe(403);
  });
});
