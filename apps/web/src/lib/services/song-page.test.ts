// @vitest-environment node
/** What the three list routes read from their address. */
import type { NextRequest } from 'next/server';
import { describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ history: vi.fn(), favorites: vi.fn(), dislikes: vi.fn() }));

vi.mock('@/lib/api-route', () => ({
  authedRoute: (_name: string, _kind: string, handler: unknown) => handler,
  readJsonBody: vi.fn(),
}));
vi.mock('@/lib/api', () => ({ apiSuccess: (data: unknown) => data }));
vi.mock('@/lib/services/history', () => ({ pageHistory: mocks.history, clearHistory: vi.fn() }));
vi.mock('@/lib/services/favorites', () => ({ pageFavorites: mocks.favorites }));
vi.mock('@/lib/services/dislikes', () => ({
  pageDislikesForUser: mocks.dislikes,
  addDislikeForUser: vi.fn(),
}));

type Get = (args: unknown) => Promise<unknown>;
const get = async (route: { GET: unknown }, search: string) =>
  (route.GET as Get)({
    user: { id: 'u' },
    request: { nextUrl: new URL(`https://x.test/?${search}`) } as unknown as NextRequest,
  });

const routes = [
  ['history', () => import('@/app/api/user/history/route'), mocks.history, 'u'],
  ['favorites', () => import('@/app/api/user/favorites/route'), mocks.favorites, 'u'],
  ['dislikes', () => import('@/app/api/user/dislikes/route'), mocks.dislikes, { id: 'u' }],
] as const;

describe.each(routes)('GET /api/user/%s', (_name, load, service, user) => {
  it('passes the query on, an empty parameter meaning none', async () => {
    const route = await load();
    await get(route, 'q=a+b&sort=title&limit=10&cursor=abc');
    expect(service).toHaveBeenLastCalledWith(user, {
      q: 'a b',
      sort: 'title',
      limit: 10,
      cursor: 'abc',
    });
    await get(route, 'q=&sort=&limit=&cursor=');
    expect(service).toHaveBeenLastCalledWith(user, {});
  });

  it.each(['limit=0', 'limit=101', 'sort=random', `q=${'x'.repeat(201)}`])(
    'refuses %s',
    async (search) => {
      await expect(get(await load(), search)).rejects.toThrow('Invalid list query.');
    },
  );
});
