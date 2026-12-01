import type { Redis } from '@discord-music/shared/redis';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  parseLavalinkTrack,
  SHARED_CACHE_VERSION,
  SharedCacheTier,
  sharedCacheKey,
} from './shared-cache.js';

interface FakeRedis {
  status: string;
  get: ReturnType<typeof vi.fn>;
  set: ReturnType<typeof vi.fn>;
}

function fakeRedis(overrides: Partial<FakeRedis> = {}): FakeRedis {
  return {
    status: 'ready',
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue('OK'),
    ...overrides,
  };
}

function tierFor(redis: FakeRedis | undefined, readTimeoutMs?: number): SharedCacheTier {
  return new SharedCacheTier({
    redis: () => redis as unknown as Redis | undefined,
    ...(readTimeoutMs === undefined ? {} : { readTimeoutMs }),
  });
}

const asString = (raw: unknown): string | undefined => (typeof raw === 'string' ? raw : undefined);

afterEach(() => {
  vi.useRealTimers();
});

describe('sharedCacheKey', () => {
  it('is built through redisKey with a version segment', () => {
    expect(sharedCacheKey('search', 'ytsearch:abc')).toBe(
      `dmp:musiccache:${SHARED_CACHE_VERSION}:search:ytsearch:abc`,
    );
  });

  it('hashes very long keys deterministically', () => {
    const long = 'x'.repeat(500);
    expect(sharedCacheKey('meta', long)).toBe(sharedCacheKey('meta', long));
    expect(sharedCacheKey('meta', long).length).toBeLessThan(100);
  });
});

describe('SharedCacheTier.read', () => {
  it('returns the parsed value and its absolute expiry', async () => {
    const expiresAt = Date.now() + 60_000;
    const redis = fakeRedis({
      get: vi.fn().mockResolvedValue(JSON.stringify({ expiresAt, value: 'hi' })),
    });
    await expect(tierFor(redis).read('k', asString)).resolves.toEqual({ value: 'hi', expiresAt });
  });

  it('skips Redis when it is missing or not ready', async () => {
    const down = fakeRedis({ status: 'reconnecting' });
    await expect(tierFor(down).read('k', asString)).resolves.toBeUndefined();
    expect(down.get).not.toHaveBeenCalled();
    await expect(tierFor(undefined).read('k', asString)).resolves.toBeUndefined();
  });

  it('treats a rejecting GET as a miss', async () => {
    const redis = fakeRedis({ get: vi.fn().mockRejectedValue(new Error('boom')) });
    await expect(tierFor(redis).read('k', asString)).resolves.toBeUndefined();
  });

  it('gives up on a hanging GET within the bound, and a late rejection is not unhandled', async () => {
    let rejectGet: (error: Error) => void = () => undefined;
    const redis = fakeRedis({
      get: vi.fn().mockReturnValue(
        new Promise((_resolve, reject) => {
          rejectGet = reject;
        }),
      ),
    });
    const started = Date.now();
    await expect(tierFor(redis, 30).read('k', asString)).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(500);
    rejectGet(new Error('late'));
    await new Promise((resolve) => setTimeout(resolve, 10));
  });

  it.each([
    ['bad JSON', '{not json'],
    ['wrong envelope', JSON.stringify({ nope: 1 })],
    ['wrong value shape', JSON.stringify({ expiresAt: Date.now() + 1000, value: 42 })],
    ['expired', JSON.stringify({ expiresAt: Date.now() - 1, value: 'x' })],
  ])('treats %s as a miss', async (_name, raw) => {
    const redis = fakeRedis({ get: vi.fn().mockResolvedValue(raw) });
    await expect(tierFor(redis).read('k', asString)).resolves.toBeUndefined();
  });
});

describe('SharedCacheTier.write', () => {
  it('sets JSON with PX and the absolute expiry', () => {
    const redis = fakeRedis();
    tierFor(redis).write('k', { a: 1 }, 5_000);
    expect(redis.set).toHaveBeenCalledTimes(1);
    const [key, payload, mode, ttl] = redis.set.mock.calls[0] as [string, string, string, number];
    expect(key).toBe('k');
    expect(mode).toBe('PX');
    expect(ttl).toBe(5_000);
    const parsed = JSON.parse(payload) as { expiresAt: number; value: unknown };
    expect(parsed.value).toEqual({ a: 1 });
    expect(parsed.expiresAt).toBeGreaterThan(Date.now());
  });

  it('never throws or leaks a rejection', async () => {
    const redis = fakeRedis({ set: vi.fn().mockRejectedValue(new Error('boom')) });
    expect(() => {
      tierFor(redis).write('k', 1, 1000);
    }).not.toThrow();
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(() => {
      tierFor(redis).write('k', circular, 1000);
    }).not.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 5));
  });

  it('does nothing when Redis is not ready', () => {
    const redis = fakeRedis({ status: 'end' });
    tierFor(redis).write('k', 1, 1000);
    expect(redis.set).not.toHaveBeenCalled();
  });
});

describe('parseLavalinkTrack', () => {
  const good = {
    encoded: 'e',
    pluginInfo: { x: 1 },
    info: {
      identifier: 'i',
      title: 't',
      author: 'a',
      length: 1,
      isStream: false,
      uri: null,
      sourceName: 'youtube',
    },
  };

  it('accepts a track and keeps unknown fields', () => {
    expect(parseLavalinkTrack(good)).toMatchObject({ pluginInfo: { x: 1 } });
  });

  it('rejects a malformed track', () => {
    expect(parseLavalinkTrack({ ...good, info: { ...good.info, length: 'long' } })).toBeUndefined();
    expect(parseLavalinkTrack({ encoded: 'e' })).toBeUndefined();
  });
});
