// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  cachedForUser,
  clearUserCache,
  USER_CACHE_MAX_ENTRIES,
  USER_CACHE_MAX_USERS,
  USER_CACHE_TTL_MS,
  userCacheSize,
} from './user-cache';

const value = <T>(result: T) => vi.fn(() => Promise.resolve(result));

afterEach(() => {
  vi.useRealTimers();
});

describe('cachedForUser', () => {
  it('keeps users apart and clears only one', async () => {
    await expect(cachedForUser('a', 'k', value(1))).resolves.toBe(1);
    await expect(cachedForUser('b', 'k', value(2))).resolves.toBe(2);
    await expect(cachedForUser('a', 'k', value(3))).resolves.toBe(1);

    clearUserCache('a');

    await expect(cachedForUser('a', 'k', value(4))).resolves.toBe(4);
    await expect(cachedForUser('b', 'k', value(5))).resolves.toBe(2);
  });

  it('shares a load in flight, but not with callers after a clear', async () => {
    let finish: (result: string) => void = () => undefined;
    const slow = vi.fn(() => new Promise<string>((resolve) => (finish = resolve)));
    const first = cachedForUser('c', 'k', slow);
    const joined = cachedForUser('c', 'k', slow);
    expect(slow).toHaveBeenCalledOnce();

    clearUserCache('c');
    const after = cachedForUser('c', 'k', value('new'));
    finish('old');

    await expect(Promise.all([first, joined, after])).resolves.toEqual(['old', 'old', 'new']);
    await expect(cachedForUser('c', 'k', value('newer'))).resolves.toBe('new');
  });

  it('forgets a failure and expires after the time to live', async () => {
    vi.useFakeTimers();
    await expect(cachedForUser('d', 'k', () => Promise.reject(new Error('no')))).rejects.toThrow();
    await expect(cachedForUser('d', 'k', value(1))).resolves.toBe(1);
    vi.advanceTimersByTime(USER_CACHE_TTL_MS - 1);
    await expect(cachedForUser('d', 'k', value(2))).resolves.toBe(1);
    vi.advanceTimersByTime(1);
    await expect(cachedForUser('d', 'k', value(3))).resolves.toBe(3);
  });

  it('lets go of expired entries, other users’ too, while adding one', async () => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(2 * USER_CACHE_TTL_MS);
    await cachedForUser('idle', 'a', value(1));
    await cachedForUser('idle', 'b', value(2));
    vi.advanceTimersByTime(USER_CACHE_TTL_MS);
    await cachedForUser('busy', 'k', value(3));
    expect(userCacheSize()).toBe(1);
  });

  it('drops the oldest entry and the oldest user when full', async () => {
    for (let n = 0; n <= USER_CACHE_MAX_ENTRIES; n += 1) {
      await cachedForUser('e', String(n), value(n));
    }
    await expect(cachedForUser('e', '1', value(-1))).resolves.toBe(1);
    await expect(cachedForUser('e', '0', value(-1))).resolves.toBe(-1);

    for (let n = 0; n < USER_CACHE_MAX_USERS; n += 1) {
      await cachedForUser(`user-${String(n)}`, 'k', value(n));
    }
    await expect(cachedForUser('e', '2', value(-2))).resolves.toBe(-2);
  });
});
