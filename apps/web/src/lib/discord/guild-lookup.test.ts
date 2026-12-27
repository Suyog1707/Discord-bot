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
  mgets: 0,
  redisHangs: false,
}));

vi.mock('@/lib/env', () => ({ getEnv: () => ({ BOT_TOKEN: mocks.token }) }));
vi.mock('@/lib/logger', () => {
  const log = (...args: unknown[]) => mocks.logged.push(args);
  return { getLogger: () => ({ warn: log, debug: log, info: log, error: log }) };
});
vi.mock('@/lib/redis', () => {
  const hang = () => new Promise<never>(() => undefined);
  const client = {
    get: (key: string) =>
      mocks.redisHangs ? hang() : Promise.resolve(mocks.redis.get(key) ?? null),
    mget: (...keys: string[]) => {
      mocks.mgets += 1;
      return mocks.redisHangs
        ? hang()
        : Promise.resolve(keys.map((key) => mocks.redis.get(key) ?? null));
    },
    set: (key: string, value: string, _ex: string, ttl: number) => {
      if (mocks.redisHangs) return hang();
      mocks.redis.set(key, value);
      mocks.ttl.set(key, ttl);
      return Promise.resolve('OK');
    },
  };
  return {
    getReadyRedis: () =>
      mocks.redisDown ? Promise.reject(new Error('down')) : Promise.resolve(client),
  };
});

const fetchMock = vi.fn<(url: string, init?: RequestInit) => Promise<Response>>();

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
  mocks.mgets = 0;
  mocks.redisHangs = false;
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
      () => Promise.resolve(json({ message: TOKEN }, 500)),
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
      message: 'Discord is busy. Please try again shortly.',
    });
    // The fail-fast while paused says the same.
    await expect(listGuildRoles(GUILD)).rejects.toMatchObject({
      statusCode: 429,
      retryAfterSeconds: 2,
      message: 'Discord is busy. Please try again shortly.',
    });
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

describe('lookUpGuildMembers', () => {
  const id = (n: number) => `2000000000000000${String(n).padStart(2, '0')}`;
  const ids = (count: number) => Array.from({ length: count }, (_, n) => id(n));
  const asked = (url: string) => url.slice(url.lastIndexOf('/') + 1);
  const found = (url: string) => Promise.resolve(json(member(asked(url))));
  const statuses = (answers: readonly { status: string }[]) => answers.map((one) => one.status);

  it('asks by id and keeps only the three fields', async () => {
    const { lookUpGuildMembers } = await load();
    fetchMock.mockImplementation(() =>
      Promise.resolve(
        json(
          member(id(1), {
            nick: null,
            user: {
              id: id(1),
              username: 'u',
              global_name: 'Global',
              avatar: 'abc',
              email: 'a@b.c',
            },
          }),
        ),
      ),
    );

    await expect(lookUpGuildMembers(GUILD, [id(1), id(1)])).resolves.toStrictEqual([
      {
        status: 'member',
        id: id(1),
        name: 'Global',
        avatar: `https://cdn.discordapp.com/avatars/${id(1)}/abc.png`,
      },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe(`https://discord.com/api/v10/guilds/${GUILD}/members/${id(1)}`);
    expect(init).toMatchObject({
      headers: { Authorization: `Bot ${TOKEN}` },
      cache: 'no-store',
      redirect: 'error',
    });
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    expect([...mocks.redis.values()].join()).not.toMatch(/a@b\.c|joined_at|roles/u);
  });

  it('never puts an id that is not a snowflake into a URL', async () => {
    const { lookUpGuildMembers } = await load();
    await expect(lookUpGuildMembers(GUILD, ['1/../../x', '12'])).resolves.toEqual([
      { id: '1/../../x', status: 'unknown' },
      { id: '12', status: 'unknown' },
    ]);
    await expect(lookUpGuildMembers('bad', [id(1)])).rejects.toMatchObject({ statusCode: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('takes 50 ids, three requests at a time, in order', async () => {
    const { lookUpGuildMembers } = await load();
    let running = 0;
    let most = 0;
    fetchMock.mockImplementation(async (url) => {
      most = Math.max(most, (running += 1));
      await new Promise((resolve) => setTimeout(resolve, 1));
      running -= 1;
      return found(url);
    });

    const answers = await lookUpGuildMembers(GUILD, ids(60));

    expect(answers.map((one) => one.id)).toEqual(ids(50));
    expect(new Set(statuses(answers))).toEqual(new Set(['member']));
    expect(fetchMock).toHaveBeenCalledTimes(50);
    expect(most).toBe(3);
    expect(mocks.mgets).toBe(1);
  });

  it.each([
    [404, { code: 10007 }, 'left'],
    [404, { code: 10013 }, 'left'],
    [404, { code: 10004 }, 'unknown'],
    [404, { message: 'no code' }, 'unknown'],
    [403, { code: 10007 }, 'unknown'],
    [500, {}, 'unknown'],
    [200, { nothing: true }, 'unknown'],
    [200, member('299999999999999999'), 'unknown'],
  ])('reads a %i with %j as %s', async (status, body, expected) => {
    const { lookUpGuildMembers } = await load();
    fetchMock.mockResolvedValue(json(body, status));
    await expect(lookUpGuildMembers(GUILD, [id(1)])).resolves.toEqual([
      { id: id(1), status: expected },
    ]);
    expect(mocks.redis.size).toBe(expected === 'unknown' ? 0 : 1);
  });

  it('does not throw or leak for a time-out, a bad body or a missing token', async () => {
    const { lookUpGuildMembers } = await load();
    fetchMock
      .mockImplementationOnce(() => Promise.reject(new Error(`Bot ${TOKEN} timed out`)))
      .mockImplementationOnce(() => Promise.resolve(new Response('<html>', { status: 404 })));

    await expect(lookUpGuildMembers(GUILD, ids(2))).resolves.toEqual([
      { id: id(0), status: 'unknown' },
      { id: id(1), status: 'unknown' },
    ]);
    expect(mocks.logged).toHaveLength(1);
    expect(JSON.stringify(mocks.logged)).not.toContain(TOKEN);

    mocks.token = undefined;
    await expect(lookUpGuildMembers(GUILD, ids(2))).resolves.toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('caches members and leavers for five minutes, read in one go', async () => {
    const { lookUpGuildMembers } = await load();
    fetchMock.mockImplementation((url) =>
      asked(url) === id(1) ? Promise.resolve(json({ code: 10007 }, 404)) : found(url),
    );
    const first = await lookUpGuildMembers(GUILD, ids(2));

    await expect(lookUpGuildMembers(GUILD, ids(2))).resolves.toEqual(first);
    expect(statuses(first)).toEqual(['member', 'left']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect([...mocks.ttl.values()]).toEqual([300, 300]);
    expect(mocks.mgets).toBe(2);

    // Another server is another key, and a copy of the wrong shape or id is not used.
    await lookUpGuildMembers(OTHER, [id(0)]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const [one, two] = [...mocks.redis.keys()];
    mocks.redis.set(one ?? '', JSON.stringify({ id: id(5), status: 'left' }));
    mocks.redis.set(two ?? '', '{"status":"unknown"}');
    await lookUpGuildMembers(GUILD, ids(2));
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it('shares a request in flight', async () => {
    const { lookUpGuildMembers } = await load();
    fetchMock.mockImplementation(found);
    await Promise.all([lookUpGuildMembers(GUILD, ids(3)), lookUpGuildMembers(GUILD, ids(3))]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('starts nothing more after a 429, even once the pause has passed', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { lookUpGuildMembers } = await load();
    fetchMock.mockImplementation(async (url) => {
      if (asked(url) === id(4)) return json({}, 429, { 'Retry-After': '1' });
      // The others answer after the pause is over.
      if (asked(url) > id(2)) {
        await new Promise((resolve) => setTimeout(resolve, 5));
        vi.setSystemTime(Date.now() + 2_000);
      }
      return found(url);
    });

    const answers = await lookUpGuildMembers(GUILD, ids(20));

    expect(answers).toHaveLength(20);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(7);
    expect(answers[4]?.status).toBe('unknown');
    expect(answers.slice(7).every((one) => one.status === 'unknown')).toBe(true);
    expect(answers[0]?.status).toBe('member');
    expect(mocks.logged).toHaveLength(1);
  });

  it('calls nothing while paused, but still answers from the cache', async () => {
    const { lookUpGuildMembers } = await load();
    fetchMock.mockImplementationOnce(found);
    await lookUpGuildMembers(GUILD, [id(0)]);
    fetchMock.mockImplementationOnce(() => Promise.resolve(json({}, 429, { 'Retry-After': '30' })));
    await lookUpGuildMembers(GUILD, [id(1)]);

    const answers = await lookUpGuildMembers(GUILD, ids(3));

    expect(statuses(answers)).toEqual(['member', 'unknown', 'unknown']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('gives up on the rest after about eight seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const limit = vi.spyOn(AbortSignal, 'timeout');
    const { lookUpGuildMembers } = await load();
    // Each request takes a second of the clock.
    fetchMock.mockImplementation((url) => {
      vi.setSystemTime(Date.now() + 1_000);
      return found(url);
    });

    const answers = await lookUpGuildMembers(GUILD, ids(30));

    expect(fetchMock).toHaveBeenCalledTimes(8);
    expect(statuses(answers)).toEqual([
      ...Array<string>(8).fill('member'),
      ...Array<string>(22).fill('unknown'),
    ]);
    // The last two had less than three seconds left.
    expect(limit.mock.calls.map(([ms]) => ms)).toEqual([
      ...Array<number>(6).fill(3_000),
      2_000,
      1_000,
    ]);
    limit.mockRestore();
  });
});

describe('401 and 403', () => {
  const id = (n: number) => `2000000000000000${String(n).padStart(2, '0')}`;
  const ids = (count: number) => Array.from({ length: count }, (_, n) => id(n));
  const refused = (status: number) => () => Promise.resolve(json({}, status));
  const unavailable = {
    statusCode: 502,
    message: 'Role and member names are not available right now.',
  };

  it.each(['roles', 'members'] as const)(
    'a 403 pauses %s for that server for a minute, as unavailable',
    async (lookup) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const lookups = await load();
      const call = (guild: string) =>
        lookup === 'roles' ? lookups.listGuildRoles(guild) : lookups.searchGuildMembers(guild, 'a');
      fetchMock.mockImplementationOnce(refused(403));
      fetchMock.mockImplementation(() => Promise.resolve(json([])));

      await expect(call(GUILD)).rejects.toMatchObject(unavailable);
      vi.setSystemTime(Date.now() + 59_000);
      await expect(call(GUILD)).rejects.toMatchObject(unavailable);
      expect(fetchMock).toHaveBeenCalledTimes(1);

      await expect(call(OTHER)).resolves.toEqual([]);
      vi.setSystemTime(Date.now() + 1_000);
      await expect(call(GUILD)).resolves.toEqual([]);
      expect(fetchMock).toHaveBeenCalledTimes(3);
    },
  );

  it('a 401 pauses every lookup for every server', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const { listGuildRoles, searchGuildMembers, lookUpGuildMembers } = await load();
    fetchMock.mockImplementationOnce(refused(401));
    fetchMock.mockImplementation(() => Promise.resolve(json([])));

    await expect(listGuildRoles(GUILD)).rejects.toMatchObject(unavailable);
    await expect(listGuildRoles(OTHER)).rejects.toMatchObject(unavailable);
    await expect(searchGuildMembers(OTHER, 'a')).rejects.toMatchObject(unavailable);
    await expect(lookUpGuildMembers(OTHER, [id(0)])).resolves.toEqual([
      { id: id(0), status: 'unknown' },
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(Date.now() + 60_000);
    await expect(listGuildRoles(GUILD)).resolves.toEqual([]);
  });

  it.each([401, 403])('a %i stops a batch of ids', async (status) => {
    const { lookUpGuildMembers } = await load();
    fetchMock.mockImplementation(refused(status));

    const answers = await lookUpGuildMembers(GUILD, ids(20));
    await lookUpGuildMembers(GUILD, ids(20));

    expect(answers.every((one) => one.status === 'unknown')).toBe(true);
    // Only the three already on their way.
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(mocks.redis.size).toBe(0);
  });
});

describe('a Redis that never answers', () => {
  const ID = '200000000000000000';

  it('holds up neither a list nor the calls sharing it', async () => {
    vi.useFakeTimers();
    const { listGuildRoles } = await load();
    mocks.redisHangs = true;
    fetchMock.mockImplementation(() => Promise.resolve(json([role('10', 1)])));

    const both = Promise.all([listGuildRoles(GUILD), listGuildRoles(GUILD)]);
    // One second for the read; the write is not waited for.
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(both).resolves.toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Nothing is left in flight: the next call asks again.
    const next = listGuildRoles(GUILD);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(next).resolves.toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('holds up no lookup by id', async () => {
    vi.useFakeTimers();
    const { lookUpGuildMembers } = await load();
    mocks.redisHangs = true;
    fetchMock.mockImplementation(() => Promise.resolve(json(member(ID))));

    const answers = lookUpGuildMembers(GUILD, [ID]);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(answers).resolves.toMatchObject([{ id: ID, status: 'member' }]);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(0);
  });
});
