// @vitest-environment node
import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ page: vi.fn(), limit: vi.fn() }));
vi.mock('@/lib/auth/session', () => ({ requireUser: () => Promise.resolve({ id: 'u' }) }));
vi.mock('@/lib/rate-limit', () => ({
  enforceRateLimit: mocks.limit,
  RATE_LIMITS: { read: { limit: 'read' }, write: { limit: 'write' } },
}));
vi.mock('@/lib/services/playlist-pages', async (original) => ({
  ...(await original<object>()),
  pagePlaylistTracks: mocks.page,
}));

const { GET } = await import('./route');

const get = (query: string) =>
  GET(new NextRequest(`https://music.example.com/api/playlist/p/tracks${query}`), {
    params: Promise.resolve({ playlistId: 'p' }),
  });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.page.mockResolvedValue({ items: [], nextCursor: null, total: 0 });
});

describe('GET /api/playlist/:playlistId/tracks', () => {
  it('pages the signed-in user’s playlist, as a read', async () => {
    const response = await get('?q=a&sort=title&limit=5&cursor=');
    expect(await response.json()).toEqual({
      success: true,
      data: { items: [], nextCursor: null, total: 0 },
    });
    expect(mocks.page).toHaveBeenCalledWith('u', 'p', { q: 'a', sort: 'title', limit: 5 });
    expect(mocks.limit.mock.calls[0]?.[0]).toMatchObject({ limit: 'read' });
  });

  it('refuses a bad query', async () => {
    expect((await get('?limit=1000')).status).toBe(400);
    expect(mocks.page).not.toHaveBeenCalled();
  });
});
