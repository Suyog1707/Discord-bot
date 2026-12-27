// @vitest-environment node
import { NotFoundError, UpstreamError, ValidationError } from '@discord-music/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { restoreDislikes, restoreFavorite, takeOutDislikes, takeOutFavorite } from './undo';

const mocks = vi.hoisted(() => ({ queryRaw: vi.fn(), getReadyRedis: vi.fn() }));

vi.mock('@/lib/db', () => ({ getDb: () => ({ $queryRaw: mocks.queryRaw }) }));
vi.mock('@/lib/redis', () => ({ getReadyRedis: mocks.getReadyRedis }));
vi.mock('@/lib/logger', () => ({ getLogger: () => ({ warn: vi.fn() }) }));

const broken = {
  unset: () => Promise.resolve(undefined),
  failing: () => Promise.reject(new Error('down')),
  silent: () => new Promise(() => undefined),
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.queryRaw.mockResolvedValue([{ id: 'row' }]);
});

describe('removing without a working Redis', () => {
  it.each(Object.entries(broken))('still removes when it is %s', async (_name, redis) => {
    mocks.getReadyRedis.mockImplementation(redis);
    await expect(takeOutFavorite('u', 'f')).resolves.toEqual({ undoToken: null });
    await expect(takeOutDislikes('u', ['k'])).resolves.toEqual({ removed: 1, undoToken: null });
  });

  it('says a missing favorite is not found', async () => {
    mocks.queryRaw.mockResolvedValue([]);
    await expect(takeOutFavorite('u', 'f')).rejects.toBeInstanceOf(NotFoundError);
  });

  it.each([broken.failing, broken.silent])(
    'asks to try again when a restore cannot reach it',
    async (redis) => {
      mocks.getReadyRedis.mockImplementation(redis);
      const restored = restoreFavorite('u', 'a'.repeat(32));
      await expect(restored).rejects.toBeInstanceOf(UpstreamError);
      await expect(restoreDislikes('u', 'a'.repeat(32))).rejects.toThrow('Please try again');
    },
  );

  it('refuses text the database cannot hold before asking it', async () => {
    for (const bad of ['a\0', 'a\uD83C']) {
      await expect(takeOutFavorite('u', bad)).rejects.toBeInstanceOf(NotFoundError);
      await expect(takeOutDislikes('u', ['k', bad])).rejects.toBeInstanceOf(ValidationError);
    }
    expect(mocks.queryRaw).not.toHaveBeenCalled();
  });

  it('cannot restore, and never looks up a malformed token', async () => {
    mocks.getReadyRedis.mockImplementation(broken.unset);
    await expect(restoreFavorite('u', 'a'.repeat(32))).rejects.toThrow('no longer be undone');
    mocks.getReadyRedis.mockClear();
    for (const token of ['', 'short', `${'a'.repeat(30)}:x`, 'a'.repeat(33)]) {
      await expect(restoreDislikes('u', token)).rejects.toBeInstanceOf(NotFoundError);
    }
    expect(mocks.getReadyRedis).not.toHaveBeenCalled();
  });
});
