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

const { decodeSongCursor, encodeSongCursor } = await import('./song-page');
const { analyticsDaysQuerySchema } = await import('./analytics');
const { runOperation } = await import('@/lib/data/operations');

const context = { userId: 'user-1', sessionToken: null };
const encoded = (text: string) => Buffer.from(text).toString('base64url');

beforeEach(() => {
  vi.resetAllMocks();
});

describe('the list cursor', () => {
  it.each([
    { sort: 'newest', at: new Date('2026-12-27T10:11:12.013Z'), id: 'cm1abc-_9' },
    { sort: 'oldest', at: new Date('2026-12-27T10:11:12.013Z'), id: 'a' },
    { sort: 'title', keys: ['a "quoted" | title', 'żółć 東京'], id: 'a' },
    { sort: 'artist', keys: ['', ''], id: 'a' },
  ] as const)('survives the round trip by $sort', (value) => {
    expect(decodeSongCursor(encodeSongCursor(value), value.sort)).toEqual(value);
  });

  const at = '2026-12-27T10:11:12.013Z';
  it.each([
    '',
    'nonsense',
    '!!!',
    encoded(`${at}|abc`),
    encoded('{}'),
    encoded(JSON.stringify(['newest', at])),
    encoded(JSON.stringify(['newest', at, ''])),
    encoded(JSON.stringify(['newest', '2026-12-27', 'abc'])),
    encoded(JSON.stringify(['newest', '2026-02-30T10:11:12.013Z', 'abc'])),
    encoded(JSON.stringify(['newest', '2026-13-01T10:11:12.013Z', 'abc'])),
    encoded(JSON.stringify(['newest', at, 'a b'])),
    encoded(JSON.stringify(['newest', at, 'a\u0000'])),
    encoded(JSON.stringify(['title', 'a', 'b', 'c'])),
  ])('refuses %j', (cursor) => {
    expect(() => decodeSongCursor(cursor, 'newest')).toThrow(ValidationError);
  });

  it('refuses a cursor made under another sort, or a NUL', () => {
    const cursor = encodeSongCursor({ sort: 'title', keys: ['a', 'b'], id: 'c' });
    expect(() => decodeSongCursor(cursor, 'artist')).toThrow(ValidationError);
    // Escaped in the JSON, as a crafted cursor would carry them.
    for (const key of ['a\\u0000', 'a\\ud83c']) {
      const broken = encoded(`["title","${key}","b","c"]`);
      expect(() => decodeSongCursor(broken, 'title')).toThrow(ValidationError);
    }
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

  it.each([
    [[]],
    [[null]],
    [[{ limit: 0 }]],
    [[{ limit: 101 }]],
    [[{ cursor: 5 }]],
    [[{ sort: 'random' }]],
    [[{ q: 'x'.repeat(201) }]],
  ])('refuses the history page %j', async (args) => {
    await expect(runOperation('pageHistory', context, args)).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(mocks.pageHistory).not.toHaveBeenCalled();
  });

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
