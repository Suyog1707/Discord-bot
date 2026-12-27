import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { middleware } from '../middleware';

const COOKIE = '__Secure-authjs.session-token';
const SITE = 'https://music.example.com';

const answer = (body: unknown, status = 200) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
const signedIn = () => answer({ success: true, data: { id: 'user-1' } });

const fetchMock = vi.fn<(url: URL, init: RequestInit) => Promise<Response>>();

function visit(url: string, init: { method?: string; headers?: Record<string, string> } = {}) {
  return middleware(
    new NextRequest(url, {
      ...init,
      headers: { cookie: `${COOKIE}=token-1; theme=dark`, ...init.headers },
    }),
  );
}

function vercel(): void {
  vi.stubEnv('BACKEND_PROXY_ENABLED', 'true');
  vi.stubEnv('WEB_BACKEND_LOCAL', '');
  vi.stubEnv('BACKEND_PROXY_URL', 'https://device.tailnet.ts.net');
  vi.stubEnv('ORIGIN_SECRET', 'server-secret');
}

function local(): void {
  vi.stubEnv('BACKEND_PROXY_ENABLED', '');
  vi.stubEnv('WEB_BACKEND_LOCAL', 'true');
  vi.stubEnv('NEXTAUTH_URL', SITE);
  vi.stubEnv('PORT', '3000');
}

beforeEach(() => {
  fetchMock.mockReset().mockImplementation(() => Promise.resolve(signedIn()));
  vi.stubGlobal('fetch', fetchMock);
  vercel();
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('the home page for a signed-in visitor', () => {
  it('redirects to the dashboard on Vercel, asking the backend with the session only', async () => {
    const response = await visit(`${SITE}/?callbackUrl=//evil.com`);
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(`${SITE}/dashboard`);
    expect(response.headers.get('cache-control')).toBe('private, no-store');

    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url.href).toBe('https://device.tailnet.ts.net/api/data/session');
    expect(init).toMatchObject({ cache: 'no-store', redirect: 'manual' });
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({
      cookie: `${COOKIE}=token-1`,
      'x-music-data-call': '1',
      'x-origin-secret': 'server-secret',
      'x-public-host': 'music.example.com',
    });
  });

  it('asks its own loopback in local mode, whatever the Host says', async () => {
    local();
    vi.stubEnv('PORT', '4321');
    const response = await visit('http://evil.example/', { headers: { host: 'evil.example' } });
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe(`${SITE}/dashboard`);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url.href).toBe('http://127.0.0.1:4321/api/data/session');
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({
      cookie: `${COOKIE}=token-1`,
      'x-music-data-call': '1',
    });
  });

  it('encodes the cookie value', async () => {
    await visit(`${SITE}/`, { headers: { cookie: `${COOKIE}=a%3Bb%20c` } });
    expect(new Headers(fetchMock.mock.calls[0]?.[1].headers).get('cookie')).toBe(
      `${COOKIE}=a%3Bb%20c`,
    );
  });

  it.each([
    ['an expired session', () => answer({ success: true, data: null })],
    ['a server error', () => answer({ success: true, data: { id: 'user-1' } }, 500)],
    ['a redirect', () => answer('', 302)],
    ['a malformed body', () => answer('<html>')],
    ['a null body', () => answer(null)],
    ['an empty id', () => answer({ success: true, data: { id: '' } })],
    ['a failure envelope', () => answer({ success: false, data: { id: 'user-1' } })],
  ])('serves the page for %s', async (_name, respond) => {
    fetchMock.mockResolvedValue(respond());
    const response = await visit(`${SITE}/`);
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it.each([new DOMException('timed out', 'TimeoutError'), new TypeError('fetch failed')])(
    'serves the page when the check throws (%s)',
    async (error) => {
      fetchMock.mockRejectedValue(error);
      expect((await visit(`${SITE}/`)).headers.get('x-middleware-next')).toBe('1');
    },
  );

  it('makes no call without a session cookie, for other methods or other paths', async () => {
    await middleware(new NextRequest(`${SITE}/`));
    await visit(`${SITE}/`, { method: 'POST' });
    for (const path of ['/login', '/dashboard', '/dashboard/settings', '/api/health', '/apiary']) {
      await visit(`${SITE}${path}`);
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('headers only the middleware may set', () => {
  it('tells dashboard pages which page they are, overwriting the browser', async () => {
    for (const setUp of [vercel, local]) {
      setUp();
      const response = await visit(`${SITE}/dashboard/playlists/p1?tab=2`, {
        headers: { 'x-page-path': '//evil.com' },
      });
      expect(response.headers.get('x-middleware-request-x-page-path')).toBe(
        '/dashboard/playlists/p1?tab=2',
      );
      expect(response.headers.get('x-middleware-request-cookie')).toContain(COOKIE);
    }
  });

  it('passes on where Vercel says a visitor is, never what the browser says', async () => {
    const spoofed = { 'x-visitor-city': 'Spoofed', 'x-visitor-country': 'ZZ' };
    const bare = await visit(`${SITE}/api/auth/callback/discord`, { headers: spoofed });
    expect(bare.headers.get('x-middleware-override-headers')).not.toContain('x-visitor-');
    expect(bare.headers.get('x-middleware-request-x-visitor-city')).toBeNull();

    const located = await visit(`${SITE}/api/auth/callback/discord`, {
      headers: { ...spoofed, 'x-vercel-ip-city': 'S%C3%A3o%20Paulo', 'x-vercel-ip-country': 'BR' },
    });
    expect(located.headers.get('x-middleware-request-x-visitor-city')).toBe('S%C3%A3o%20Paulo');
    expect(located.headers.get('x-middleware-request-x-visitor-country')).toBe('BR');
  });
});
