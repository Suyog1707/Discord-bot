// @vitest-environment node
import { UnauthenticatedError } from '@discord-music/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { loadPage } from './load-page';

const mocks = vi.hoisted(() => ({ requireUserOrRedirect: vi.fn(), redirected: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({
  requireUserOrRedirect: mocks.requireUserOrRedirect,
  withDiscordLink: async (path: string, load: () => Promise<unknown>) => {
    try {
      return await load();
    } catch (error) {
      mocks.redirected(path);
      throw error;
    }
  },
}));

beforeEach(() => {
  vi.resetAllMocks();
});

describe('loadPage', () => {
  it('starts the data before the session has answered', async () => {
    const order: string[] = [];
    mocks.requireUserOrRedirect.mockImplementation(async () => {
      await Promise.resolve();
      order.push('session');
    });
    await expect(
      loadPage('/p', () => {
        order.push('load');
        return Promise.resolve(7);
      }),
    ).resolves.toBe(7);
    expect(order).toEqual(['load', 'session']);
  });

  it('redirects a signed-out visitor, whatever the data did', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    mocks.requireUserOrRedirect.mockImplementation(async () => {
      // Long enough for an unhandled rejection to be reported.
      await new Promise((resolve) => setTimeout(resolve, 20));
      throw new Error('NEXT_REDIRECT');
    });

    await expect(loadPage('/p', () => Promise.reject(new Error('data')))).rejects.toThrow(
      'NEXT_REDIRECT',
    );

    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
    expect(mocks.redirected).not.toHaveBeenCalled();
  });

  it('hands a data error to the Discord link check, a throw included', async () => {
    await expect(
      loadPage('/p', () => {
        throw new UnauthenticatedError();
      }),
    ).rejects.toBeInstanceOf(UnauthenticatedError);
    expect(mocks.redirected).toHaveBeenCalledWith('/p');
  });
});
