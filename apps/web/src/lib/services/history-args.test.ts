// @vitest-environment node
/** What history and analytics accept, checked before any database is reached. */
import { ValidationError } from '@discord-music/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ pageHistory: vi.fn(), getGuildAnalytics: vi.fn() }));

vi.mock('@/lib/services/history', async (original) => ({
  ...(await original<object>()),
  pageHistory: mocks.pageHistory,
}));
vi.mock('@/lib/services/analytics', async (original) => ({
  ...(await original<object>()),
  getGuildAnalytics: mocks.getGuildAnalytics,
}));

const { decodeHistoryCursor, encodeHistoryCursor } = await import('./history');
const { analyticsDaysQuerySchema } = await import('./analytics');
const { runOperation } = await import('@/lib/data/operations');

const context = { userId: 'user-1', sessionToken: null };
const encoded = (text: string) => Buffer.from(text).toString('base64url');

beforeEach(() => {
  vi.resetAllMocks();
});

describe('the history cursor', () => {
  it('survives the round trip', () => {
    const value = { playedAt: new Date('2026-12-27T10:11:12.013Z'), id: 'cm1abc-_9' };
    expect(decodeHistoryCursor(encodeHistoryCursor(value))).toEqual(value);
  });

  it.each([
    '',
    'nonsense',
    '!!!',
    encoded('2026-12-27T10:11:12.013Z'),
    encoded('2026-12-27T10:11:12.013Z|'),
    encoded('2026-12-27|abc'),
    encoded('2026-02-30T10:11:12.013Z|abc'),
    encoded('2026-13-01T10:11:12.013Z|abc'),
    encoded('2026-12-27T10:11:12.013Z|a b'),
    encoded('2026-12-27T10:11:12.013Z|a\u0000'),
  ])('refuses %j', (cursor) => {
    expect(() => decodeHistoryCursor(cursor)).toThrow(ValidationError);
  });
});

describe('days', () => {
  it('is 7, 30 or 90', () => {
    for (const days of ['7', '30', '90']) {
      expect(analyticsDaysQuerySchema.parse(days)).toBe(Number(days));
    }
    for (const days of ['', '0', '31', '7.0', ' 7', 'week', 7]) {
      expect(analyticsDaysQuerySchema.safeParse(days).success).toBe(false);
    }
  });
});

describe('operation arguments', () => {
  it('takes a history page', async () => {
    await runOperation('pageHistory', context, [{}]);
    await runOperation('pageHistory', context, [{ cursor: null, limit: 100 }]);
    expect(mocks.pageHistory.mock.calls).toEqual([
      ['user-1', {}],
      ['user-1', { cursor: null, limit: 100 }],
    ]);
  });

  it.each([[[]], [[null]], [[{ limit: 0 }]], [[{ limit: 101 }]], [[{ cursor: 5 }]]])(
    'refuses the history page %j',
    async (args) => {
      await expect(runOperation('pageHistory', context, args)).rejects.toBeInstanceOf(
        ValidationError,
      );
      expect(mocks.pageHistory).not.toHaveBeenCalled();
    },
  );

  it('takes analytics days, 30 when left out', async () => {
    for (const args of [['g'], ['g', null], ['g', 7], ['g', 90]]) {
      await runOperation('getGuildAnalytics', context, args);
    }
    expect(mocks.getGuildAnalytics.mock.calls.map((call) => call[2] as number)).toEqual([
      30, 30, 7, 90,
    ]);
  });

  it.each([[[]], [['g', 31]], [['g', '7']], [['g', 7, 7]], [[7]]])(
    'refuses analytics %j',
    async (args) => {
      await expect(runOperation('getGuildAnalytics', context, args)).rejects.toBeInstanceOf(
        ValidationError,
      );
      expect(mocks.getGuildAnalytics).not.toHaveBeenCalled();
    },
  );
});
