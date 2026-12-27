// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const GUILD = '300000000000000000';
const OTHER = '300000000000000001';
const TOKEN = 'bot-token-that-must-never-leak';

const mocks = vi.hoisted(() => ({
  token: undefined as string | undefined,
  redis: new Map<string, string>(),
  ttl: new Map<string, number>(),
  redisDown: false,
  logged: [] as unknown[],
}));

vi.mock('@/lib/env', () => ({ getEnv: () => ({ BOT_TOKEN: mocks.token }) }));
vi.mock('@/lib/logger', () => {
  const log = (...args: unknown[]) => mocks.logged.push(args);
  return { getLogger: () => ({ warn: log, debug: log, info: log, error: log }) };
});
vi.mock('@/lib/redis', () => ({
  getReadyRedis: () =>
    mocks.redisDown
      ? Promise.reject(new Error('down'))
      : Promise.resolve({
          get: (key: string) => Promise.resolve(mocks.redis.get(key) ?? null),
          set: (key: string, value: string, _ex: string, ttl: number) => {
            mocks.redis.set(key, value);
            mocks.ttl.set(key, ttl);
            return Promise.resolve('OK');
          },
        }),
}));

const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>();

function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers });
}

const role = (id: string, position: number, extra: Record<string, unknown> = {}) => ({
  id,
  name: `role ${id}`,
  color: 0,
  position,
  permissions: '8',
  ...extra,
});

const member = (id: string, extra: Record<string, unknown> = {}) => ({
  nick: null,
  roles: ['1'],
  joined_at: '2020-01-01T00:00:00Z',
  user: { id, username: `user${id.slice(-2)}`, email: 'a@b.c', avatar: null },
  ...extra,
});

/** A fresh copy each time: pauses and in-flight calls live in the module. */
async function load() {
  vi.resetModules();
  return import('./guild-lookup');
}

async function failure(call: Promise<unknown>): Promise<Record<string, unknown>> {
  const error = await call.then(
    () => {
      throw new Error('expected a failure');
    },
    (caught: unknown) => caught as Error,
  );
  return error as unknown as Record<string, unknown>;
}

beforeEach(() => {
  mocks.token = TOKEN;
  mocks.redis.clear();
  mocks.ttl.clear();
  mocks.redisDown = false;
  mocks.logged.length = 0;
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('listGuildRoles', () => {
  it('returns three fields, highest first, without @everyone or bot roles', async () => {
    const { listGuildRoles } = await load();
    fetchMock.mockResolvedValue(
      json([
        role(GUILD, 0),
        role('10', 1),
        role('11', 3, { color: 0x00ff0a }),
        role('12', 2, { tags: { bot_id: '99' } }),
        role('13', 2, { tags: { premium_subscriber: null } }),
      ]),
    );

    await expect(listGuildRoles(GUILD)).resolves.toStrictEqual([
      { id: '11', name: 'role 11', color: '#00ff0a' },
      { id: '13', name: 'role 13', color: null },
      { id: '10', name: 'role 10', color: null },
    ]);

    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`https://discord.com/api/v10/guilds/${GUILD}/roles`);
    expect(init).toMatchObject({
      headers: { Authorization: `Bot ${TOKEN}` },
      cache: 'no-store',
      redirect: 'error',
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it('caches for 60 seconds and shares calls in flight', async () => {
    const { listGuildRoles } = await load();
    fetchMock.mockResolvedValue(json([role('10', 1)]));

    const [first, second] = await Promise.all([listGuildRoles(GUILD), listGuildRoles(GUILD)]);
    const third = await listGuildRoles(GUILD);

    expect(second).toEqual(first);
    expect(third).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect([...mocks.ttl.values()]).toEqual([60]);
  });

  it('ignores a cached value of the wrong shape, and survives Redis being down', async () => {
    const { listGuildRoles } = await load();
    fetchMock.mockImplementation(() => Promise.resolve(json([role('10', 1)])));
    await listGuildRoles(GUILD);
    for (const key of mocks.redis.keys()) mocks.redis.set(key, '[{"id":1}]');

    await expect(listGuildRoles(GUILD)).resolves.toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    mocks.redisDown = true;
    await expect(listGuildRoles(GUILD)).resolves.toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('refuses a guild id that is not a snowflake before building a URL', async () => {
    const { listGuildRoles } = await load();
    await expect(listGuildRoles('1/../../users/@me')).rejects.toMatchObject({ statusCode: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('searchGuildMembers', () => {
  it('returns only id, name and avatar, without bots, at most ten', async () => {
    const { searchGuildMembers } = await load();
    const id = (n: number) => `1000000000000000${String(n).padStart(2, '0')}`;
    fetchMock.mockResolvedValue(
      json([
        member(id(0), {
          nick: 'Nick',
          user: { id: id(0), username: 'u', global_name: 'Global', avatar: 'abc' },
        }),
        member(id(1), { user: { id: id(1), username: 'u', global_name: 'Global' } }),
        member(id(2), { user: { id: id(2), username: 'robot', bot: true } }),
        ...Array.from({ length: 15 }, (_, n) => member(id(n + 3))),
      ]),
    );

    const found = await searchGuildMembers(GUILD, '  Ni&ck  ');

    expect(found).toHaveLength(10);
    expect(found[0]).toStrictEqual({
      id: id(0),
      name: 'Nick',
      avatar: `https://cdn.discordapp.com/avatars/${id(0)}/abc.png`,
    });
    expect(found[1]?.name).toBe('Global');
    expect(found[2]?.name).toBe('user03');
    for (const one of found) expect(Object.keys(one).sort()).toEqual(['avatar', 'id', 'name']);
    expect(JSON.stringify([found, [...mocks.redis.values()]])).not.toMatch(
      /a@b\.c|joined_at|roles|robot/u,
    );
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `https://discord.com/api/v10/guilds/${GUILD}/members/search?query=ni%26ck&limit=10`,
    );
  });

  it('caches by normalised query for 30 seconds, with the query hashed in the key', async () => {
    const { searchGuildMembers } = await load();
    fetchMock.mockImplementation(() => Promise.resolve(json([])));

    await searchGuildMembers(GUILD, 'Secretname');
    await searchGuildMembers(GUILD, ' secretNAME ');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect([...mocks.ttl.values()]).toEqual([30]);
    expect([...mocks.redis.keys()].join()).not.toContain('secretname');

    await searchGuildMembers(OTHER, 'secretname');
    await searchGuildMembers(GUILD, 'another');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});

describe('failures', () => {
  it('never caches one, and never puts the token or query anywhere', async () => {
    const { searchGuildMembers } = await load();
    const outcomes = [
      () => Promise.reject(new Error(`connect failed for Bot ${TOKEN}`)),
      () => Promise.reject(new DOMException('timed out', 'TimeoutError')),
      () => Promise.resolve(json({ message: TOKEN }, 403)),
      () => Promise.resolve(json({ not: 'a list' })),
      () => Promise.resolve(new Response('<html>', { status: 200 })),
    ];
    for (const outcome of outcomes) {
      fetchMock.mockImplementationOnce(outcome);
      const error = await failure(searchGuildMembers(GUILD, 'secretname'));
      expect(error).toMatchObject({
        statusCode: 502,
        message: 'Role and member names are not available right now.',
      });
      expect(error.cause).toBeUndefined();
      expect(JSON.stringify(error)).not.toContain(TOKEN);
    }
    expect(fetchMock).toHaveBeenCalledTimes(outcomes.length);
    expect(mocks.redis.size).toBe(0);
    expect(JSON.stringify(mocks.logged)).not.toContain(TOKEN);
    expect(JSON.stringify(mocks.logged)).not.toContain('secretname');
  });

  it('says names are unavailable without a token, and calls nothing', async () => {
    const { listGuildRoles } = await load();
    mocks.token = undefined;
    await expect(listGuildRoles(GUILD)).rejects.toMatchObject({
      statusCode: 502,
      message: 'Role and member names are not available right now.',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('429', () => {
  const limited = (headers: Record<string, string>) => () =>
    Promise.resolve(json({}, 429, headers));

  it('fails fast for that lookup and guild until the pause ends', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { listGuildRoles, searchGuildMembers } = await load();
    fetchMock.mockImplementationOnce(limited({ 'Retry-After': '1.5' }));
    fetchMock.mockImplementation(() => Promise.resolve(json([])));

    await expect(listGuildRoles(GUILD)).rejects.toMatchObject({
      statusCode: 429,
      retryAfterSeconds: 2,
    });
    await expect(listGuildRoles(GUILD)).rejects.toMatchObject({ statusCode: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await expect(listGuildRoles(OTHER)).resolves.toEqual([]);
    await expect(searchGuildMembers(GUILD, 'a')).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    vi.setSystemTime(Date.now() + 2_000);
    await expect(listGuildRoles(GUILD)).resolves.toEqual([]);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('pauses everything for a global limit, at least a second', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { listGuildRoles, searchGuildMembers } = await load();
    fetchMock.mockImplementationOnce(limited({ 'Retry-After': '0', 'X-RateLimit-Global': 'true' }));

    await expect(listGuildRoles(GUILD)).rejects.toMatchObject({ retryAfterSeconds: 1 });
    await expect(listGuildRoles(OTHER)).rejects.toMatchObject({ statusCode: 429 });
    await expect(searchGuildMembers(GUILD, 'a')).rejects.toMatchObject({ statusCode: 429 });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(mocks.redis.size).toBe(0);
  });
});
