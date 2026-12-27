import { AppError, isAppError, UnauthenticatedError } from '@discord-music/shared';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  cookies: new Map<string, { value: string }>(),
  listPlaylists: vi.fn(),
  revokeOtherSessions: vi.fn(),
  removeFavorite: vi.fn(),
  endSession: vi.fn(),
  user: null as { id: string } | null,
}));

vi.mock('next/headers', () => ({
  cookies: () => Promise.resolve(mocks.cookies),
  headers: () => Promise.resolve(new Headers({ host: 'music.example.com' })),
}));
vi.mock('@/lib/auth/index', () => ({
  auth: () => Promise.resolve(mocks.user === null ? null : { user: mocks.user }),
}));
vi.mock('@/lib/services/playlists', async (original) => ({
  ...(await original<object>()),
  listPlaylists: mocks.listPlaylists,
}));
vi.mock('@/lib/services/favorites', async (original) => ({
  ...(await original<object>()),
  removeFavorite: mocks.removeFavorite,
}));
vi.mock('@/lib/services/account', async (original) => ({
  ...(await original<object>()),
  revokeOtherSessions: mocks.revokeOtherSessions,
  endSession: mocks.endSession,
}));

const { data } = await import('./index');
const { decodeData, encodeData } = await import('./codec');
const { getCurrentUser, getVisitor } = await import('@/lib/auth/session');
const operationRoute = await import('@/app/api/data/[operation]/route');
const sessionRoute = await import('@/app/api/data/session/route');

const COOKIE = '__Secure-authjs.session-token';

/** Deliver the website's request to the backend's route, as the gateway does. */
function connectToBackend() {
  const sent = vi.fn(async (url: URL, init: RequestInit) => {
    vi.stubEnv('BACKEND_PROXY_ENABLED', '');
    // jsdom's AbortSignal is not the one Node's Request accepts.
    const { method = 'GET', headers = {}, body = null } = init;
    const request = new NextRequest(url, { method, headers, body });
    const operation = url.pathname.split('/').at(-1) ?? '';
    return operation === 'session'
      ? sessionRoute[init.method as 'GET' | 'DELETE'](request)
      : operationRoute.POST(request, { params: Promise.resolve({ operation }) });
  });
  vi.stubGlobal('fetch', sent);
  return sent;
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.cookies.clear();
  mocks.cookies.set(COOKIE, { value: 'token-1' });
  mocks.user = { id: 'user-1' };
  vi.stubEnv('BACKEND_PROXY_ENABLED', 'true');
  vi.stubEnv('BACKEND_PROXY_URL', 'https://device.tailnet.ts.net');
  vi.stubEnv('ORIGIN_SECRET', 'server-secret');
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('page data on the website', () => {
  it('brings dates across as dates', () => {
    const value = { at: new Date('2026-12-23T10:00:00Z'), rows: [{ at: null, name: 'a' }] };
    expect(decodeData(encodeData(value))).toEqual(value);
  });

  it('asks the backend, which takes the user from the session', async () => {
    const sent = connectToBackend();
    const rows = [{ id: 'p1', updatedAt: new Date('2026-12-23T10:00:00Z') }];
    mocks.listPlaylists.mockResolvedValue(rows);

    await expect(data('listPlaylists')).resolves.toEqual(rows);
    expect(mocks.listPlaylists).toHaveBeenCalledWith('user-1');
    const headers = new Headers(sent.mock.calls[0]?.[1].headers);
    expect(headers.get('x-origin-secret')).toBe('server-secret');
    expect(headers.get('x-public-host')).toBe('music.example.com');
    expect(headers.get('cookie')).toBe(`${COOKIE}=token-1`);
  });

  it.each([
    ['importSpotifyItem', 55_000],
    ['syncSpotifyPlaylist', 55_000],
    ['listPlaylists', 15_000],
  ] as const)('gives %s %i ms to answer', async (operation, ms) => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"success":true,"data":null}')));
    await (operation === 'listPlaylists' ? data(operation) : data(operation, 'id'));
    expect(timeout).toHaveBeenCalledExactlyOnceWith(ms);
    timeout.mockRestore();
  });

  it('runs the service directly beside the database', async () => {
    vi.stubEnv('BACKEND_PROXY_ENABLED', '');
    const sent = connectToBackend();
    await data('revokeOtherSessions');
    expect(mocks.revokeOtherSessions).toHaveBeenCalledWith('user-1', 'token-1');
    expect(sent).not.toHaveBeenCalled();
  });

  it('keeps the error a page acts on', async () => {
    connectToBackend();
    mocks.removeFavorite.mockRejectedValue(new AppError('NOT_FOUND', 404, 'Favorite not found.'));
    const error: unknown = await data('removeFavorite', 'f1').catch((e: unknown) => e);
    expect(isAppError(error) && [error.statusCode, error.message]).toEqual([
      404,
      'Favorite not found.',
    ]);

    vi.stubEnv('BACKEND_PROXY_ENABLED', 'true');
    mocks.user = null;
    await expect(data('listPlaylists')).rejects.toBeInstanceOf(UnauthenticatedError);
  });

  it('reports an unreachable or foreign answer as an upstream failure', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('fetch failed')));
    await expect(data('listPlaylists')).rejects.toMatchObject({ statusCode: 502 });
    await expect(getCurrentUser()).rejects.toMatchObject({ statusCode: 502 });
    await expect(getVisitor()).resolves.toBeNull();
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('Forbidden', { status: 403 })));
    await expect(data('listPlaylists')).rejects.toMatchObject({ statusCode: 502 });
  });

  it('treats a visitor without a session cookie as signed out without a call', async () => {
    const sent = connectToBackend();
    mocks.cookies.clear();
    await expect(getCurrentUser()).resolves.toBeNull();
    expect(sent).not.toHaveBeenCalled();
  });
});

describe('the data endpoint', () => {
  const call = (operation: string, body: string, headers: Record<string, string> = {}) =>
    operationRoute.POST(
      new NextRequest(`https://music.example.com/api/data/${operation}`, {
        method: 'POST',
        body,
        headers: { cookie: `${COOKIE}=token-1`, ...headers },
      }),
      { params: Promise.resolve({ operation }) },
    );
  const ours = { 'x-music-data-call': '1' };

  beforeEach(() => vi.stubEnv('BACKEND_PROXY_ENABLED', ''));

  it('does not exist for browsers', async () => {
    expect((await call('listPlaylists', '[]')).status).toBe(404);
    const request = new NextRequest('https://music.example.com/api/data/session', {
      method: 'DELETE',
      headers: { cookie: `${COOKIE}=token-1` },
    });
    expect((await sessionRoute.DELETE(request)).status).toBe(404);
    expect(mocks.endSession).not.toHaveBeenCalled();
  });

  it('refuses signed-out callers, unknown names and malformed arguments', async () => {
    expect((await call('toString', '[]', ours)).status).toBe(404);
    expect((await call('removeFavorite', '[{"not":"x"}]', ours)).status).toBe(400);
    expect((await call('removeFavorite', 'nope', ours)).status).toBe(400);
    mocks.user = null;
    expect((await call('listPlaylists', '[]', ours)).status).toBe(401);
    expect(mocks.removeFavorite).not.toHaveBeenCalled();
  });
});
