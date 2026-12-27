// @vitest-environment node
/**
 * Every route that reaches into a server refuses somebody without Manage
 * Server there, before reading anything about it. Runs the real permission
 * check and services; only the database, Redis and Discord are stand-ins.
 */
import { NextRequest } from 'next/server';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const MANAGED = '300000000000000000';
const MEMBER_ONLY = '300000000000000001';
const UNKNOWN = '300000000000000009';
const ROOM = '400000000000000001';

const mocks = vi.hoisted(() => ({
  /** Every database call, as `model.method`. */
  queries: [] as string[],
  /** Every Redis command, as `command:key`. */
  commands: [] as string[],
  fetched: [] as string[],
}));

vi.mock('@/lib/auth/session', () => ({
  requireUser: () => Promise.resolve({ id: 'user', discordId: '100000000000000001' }),
}));
vi.mock('@/lib/rate-limit', () => ({
  enforceRateLimit: () => Promise.resolve(),
  RATE_LIMITS: { read: {}, write: {}, control: {} },
}));
vi.mock('@/lib/env', () => ({
  getEnv: () => ({ BOT_TOKEN: 'token', REDIS_URL: 'redis://test' }),
}));
vi.mock('@/lib/logger', () => {
  const logger = { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() };
  return { getLogger: () => ({ ...logger, child: () => logger }) };
});
vi.mock('@/lib/db', () => {
  const results: Record<string, unknown> = {
    'account.findFirst': { access_token: 'user-token', expires_at: 4_000_000_000 },
    // The bot is in every server, so only the permission check can refuse.
    'guild.findUnique': { id: 'guild', discordId: '300000000000000000', isActive: true },
    'guildSettings.findUnique': { djUserIds: [] },
    'guildSettings.upsert': { djUserIds: [] },
    'songHistory.count': 0,
  };
  const db: unknown = new Proxy(
    {},
    {
      get: (_target, model: string) => {
        if (model === '$queryRaw') {
          return () => {
            mocks.queries.push('$queryRaw');
            return Promise.resolve([]);
          };
        }
        return new Proxy(
          {},
          {
            get: (_inner, method: string) => () => {
              const name = `${model}.${method}`;
              mocks.queries.push(name);
              return Promise.resolve(name in results ? results[name] : []);
            },
          },
        );
      },
    },
  );
  return { getDb: () => db };
});
vi.mock('@/lib/redis', () => {
  const run = (command: string, result: unknown) => (key: string) => {
    mocks.commands.push(`${command}:${key}`);
    return Promise.resolve(result);
  };
  const redis = {
    get: run('get', null),
    set: run('set', 'OK'),
    // A room owner, so that a player command would be published.
    mget: run('mget', []),
    publish: run('publish', 1),
    smembers: run('smembers', []),
  };
  return {
    getRedis: () => ({
      ...redis,
      get: (key: string) => {
        mocks.commands.push(`get:${key}`);
        return Promise.resolve(key.includes(':owner') ? 'bot' : null);
      },
    }),
    getReadyRedis: () => Promise.resolve(redis),
  };
});
vi.mock('@discord-music/shared/redis', () => ({
  createRedisClient: () => ({
    connect: () => Promise.resolve(),
    subscribe: () => Promise.resolve(1),
    disconnect: () => undefined,
    on: () => undefined,
  }),
}));

vi.stubGlobal('fetch', (url: string) => {
  mocks.fetched.push(url);
  const body = url.endsWith('/users/@me/guilds')
    ? [
        { id: MANAGED, name: 'Mine', icon: null, owner: false, permissions: '32' },
        // In the server, without Manage Server.
        { id: MEMBER_ONLY, name: 'Theirs', icon: null, owner: false, permissions: '2048' },
      ]
    : [];
  return Promise.resolve(new Response(JSON.stringify(body)));
});

const detail = await import('./[guildId]/route');
const settings = await import('./[guildId]/settings/route');
const players = await import('./[guildId]/players/route');
const roles = await import('./[guildId]/roles/route');
const members = await import('./[guildId]/members/route');
const djs = await import('./[guildId]/djs/route');
const analytics = await import('./[guildId]/analytics/route');
const events = await import('./[guildId]/events/route');
const player = await import('../player/[guildId]/route');
const musicHistory = await import('../music/[guildId]/history/route');

type Route = (
  request: NextRequest,
  context: { params: Promise<{ guildId: string }> },
) => Promise<Response>;

const routes: [string, Route, string, object?][] = [
  ['GET server detail', detail.GET, 'GET'],
  ['PATCH settings', settings.PATCH, 'PATCH', { stayConnected: true }],
  ['GET players', players.GET, 'GET'],
  ['GET roles', roles.GET, 'GET'],
  ['GET members', members.GET, 'GET'],
  ['GET djs', djs.GET, 'GET'],
  ['GET analytics', analytics.GET, 'GET'],
  ['GET events', events.GET, 'GET'],
  ['POST player', player.POST, 'POST', { action: 'pause', voiceChannelId: ROOM }],
  ['GET music history', musicHistory.GET, 'GET'],
];

async function call(
  [, route, method, body]: (typeof routes)[number],
  guildId: string,
): Promise<number> {
  const response = await route(
    new NextRequest(`http://test.local/api?q=ann&room=${ROOM}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
    { params: Promise.resolve({ guildId }) },
  );
  await response.body?.cancel();
  return response.status;
}

beforeEach(() => {
  mocks.queries.length = 0;
  mocks.commands.length = 0;
  mocks.fetched.length = 0;
});
afterAll(() => {
  vi.unstubAllGlobals();
});

describe.each(routes)('%s', (...route) => {
  it.each([MEMBER_ONLY, UNKNOWN])('403s for %s without touching it', async (guildId) => {
    expect(await call(route, guildId)).toBe(403);
    // The signed-in user's own token and guild list are all that may be read.
    expect(mocks.queries.filter((query) => query !== 'account.findFirst')).toEqual([]);
    expect(mocks.commands.filter((command) => !command.includes(':user-guilds'))).toEqual([]);
    expect(mocks.fetched.filter((url) => !url.endsWith('/users/@me/guilds'))).toEqual([]);
  });

  it('lets a manager through', async () => {
    expect(await call(route, MANAGED)).toBe(200);
  });
});
