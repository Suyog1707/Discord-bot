// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  redis: new Map<string, { value: string; expiresAt: number }>(),
  debug: vi.fn(),
  expiresAt: 4_000_000_000,
}));

vi.mock('react', () => ({ cache: <T>(fn: T) => fn }));
vi.mock('@/lib/env', () => ({ getEnv: () => ({}) }));
vi.mock('@/lib/logger', () => ({
  getLogger: () => ({ debug: mocks.debug, warn: vi.fn() }),
}));
vi.mock('@/lib/db', () => ({
  getDb: () => ({
    account: {
      findFirst: () =>
        Promise.resolve({
          access_token: 'user-secret',
          refresh_token: 'refresh-secret',
          expires_at: mocks.expiresAt,
        }),
    },
  }),
}));
vi.mock('@/lib/redis', () => ({
  getRedis: () => ({
    get: (key: string) => {
      const entry = mocks.redis.get(key);
      return Promise.resolve(entry && entry.expiresAt > Date.now() ? entry.value : null);
    },
    set: (key: string, value: string, unit: string, ttl: number) => {
      expect(unit).toBe('PX');
      mocks.redis.set(key, { value, expiresAt: Date.now() + ttl });
      return Promise.resolve('OK');
    },
  }),
}));

const fetchMock = vi.fn<(url?: string, init?: RequestInit) => Promise<Response>>();
const MINUTE = 60_000;
const guilds = (name: string) => () =>
  Promise.resolve(
    new Response(JSON.stringify([{ id: '1', name, icon: null, owner: true, permissions: '8' }])),
  );

/** A fresh module is another server instance: empty local tier, same Redis. */
async function instance() {
  vi.resetModules();
  const { fetchUserGuilds } = await import('./api');
  return async () => (await fetchUserGuilds('user')).map((guild) => guild.name);
}

/** Let a background refresh finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(0);
  mocks.redis.clear();
  mocks.debug.mockReset();
  mocks.expiresAt = 4_000_000_000;
  fetchMock.mockReset().mockImplementationOnce(guilds('old')).mockImplementation(guilds('new'));
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('guild list cache', () => {
  it('shares one call between concurrent misses', async () => {
    const read = await instance();
    await Promise.all([read(), read(), read()]);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('expires a copy from Redis five minutes after the fetch, not after the read', async () => {
    await (
      await instance()
    )();
    const read = await instance();
    vi.setSystemTime(3 * MINUTE);
    await expect(read()).resolves.toEqual(['old']);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(5 * MINUTE);
    await expect(read()).resolves.toEqual(['new']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('serves the copy from four minutes on and refreshes it once', async () => {
    const read = await instance();
    await read();
    vi.setSystemTime(4 * MINUTE - 1);
    await read();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    vi.setSystemTime(4 * MINUTE);
    await expect(Promise.all([read(), read()])).resolves.toEqual([['old'], ['old']]);
    await settle();
    await expect(read()).resolves.toEqual(['new']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('refreshes ahead a copy read from Redis too', async () => {
    await (
      await instance()
    )();
    const read = await instance();
    vi.setSystemTime(4.5 * MINUTE);
    await expect(read()).resolves.toEqual(['old']);
    await settle();
    await expect(read()).resolves.toEqual(['new']);
  });

  it('swallows a failed refresh, and never serves past five minutes', async () => {
    fetchMock
      .mockReset()
      .mockImplementationOnce(guilds('old'))
      .mockImplementation(() => Promise.resolve(new Response('', { status: 500 })));
    const read = await instance();
    await read();
    vi.setSystemTime(4 * MINUTE);
    await read();
    await settle();
    await expect(read()).resolves.toEqual(['old']);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(mocks.debug).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(mocks.debug.mock.calls)).not.toContain('user-secret');

    vi.setSystemTime(5 * MINUTE);
    await expect(read()).rejects.toMatchObject({ statusCode: 502 });
  });

  it('distrusts a copy fetched in the future, in both tiers', async () => {
    fetchMock
      .mockReset()
      .mockImplementationOnce(guilds('old'))
      .mockImplementationOnce(guilds('new'))
      .mockImplementation(guilds('newest'));
    vi.setSystemTime(10 * MINUTE);
    const first = await instance();
    await first();

    // The clock moves back. Another instance finds the copy in Redis only.
    vi.setSystemTime(9 * MINUTE);
    await expect((await instance())()).resolves.toEqual(['new']);

    // And again, for the copy the first instance holds itself.
    vi.setSystemTime(8 * MINUTE);
    await expect(first()).resolves.toEqual(['newest']);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('never reads the old list-only key', async () => {
    mocks.redis.set('dmp:cache:user-guilds:user', { value: '[]', expiresAt: MINUTE });
    await expect((await instance())()).resolves.toEqual(['old']);
  });
});

describe('a Discord call that fails to answer', () => {
  const timeout = () => new DOMException('Bearer user-secret timed out', 'TimeoutError');

  it.each([
    ['the request times out', () => Promise.reject(timeout())],
    ['the network fails', () => Promise.reject(new TypeError('fetch failed: refresh-secret'))],
    [
      'the body times out',
      () =>
        Promise.resolve(
          new Response(
            new ReadableStream({
              start: (body) => {
                body.error(timeout());
              },
            }),
          ),
        ),
    ],
  ])('is an upstream error without secrets when %s', async (_name, outcome) => {
    // A current token reaches the guild list; an expired one the token refresh.
    for (const expiresAt of [4_000_000_000, 0]) {
      mocks.expiresAt = expiresAt;
      fetchMock.mockReset().mockImplementation(outcome);
      const error = (await (await instance())().catch((caught: unknown) => caught)) as Error;

      expect(error).toMatchObject({
        statusCode: 502,
        message: 'Discord is unavailable. Please try again shortly.',
      });
      expect(error.cause).toBeUndefined();
      expect(JSON.stringify(error)).not.toMatch(/secret/u);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it('treats a rate limit as temporary, also while refreshing the token', async () => {
    // A current token reaches the guild list; an expired one the token refresh.
    for (const expiresAt of [4_000_000_000, 0]) {
      mocks.expiresAt = expiresAt;
      fetchMock
        .mockReset()
        .mockImplementation(() =>
          Promise.resolve(new Response('{}', { status: 429, headers: { 'Retry-After': '7' } })),
        );
      await expect((await instance())()).rejects.toMatchObject({
        code: 'RATE_LIMITED',
        statusCode: 429,
      });
      expect(fetchMock).toHaveBeenCalledTimes(1);
    }
  });

  it('still asks for a new sign-in when Discord refuses the refresh token', async () => {
    mocks.expiresAt = 0;
    fetchMock
      .mockReset()
      .mockImplementation(() => Promise.resolve(new Response('{}', { status: 400 })));
    await expect((await instance())()).rejects.toMatchObject({ code: 'UNAUTHENTICATED' });
  });

  it('gives every call a time limit', async () => {
    const limit = vi.spyOn(AbortSignal, 'timeout');
    await (
      await instance()
    )();
    expect(limit).toHaveBeenCalledWith(10_000);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ signal: limit.mock.results[0]?.value as AbortSignal }),
    );
    limit.mockRestore();
  });
});
