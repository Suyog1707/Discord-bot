import { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const info = vi.hoisted(() => vi.fn());
const authGet = vi.hoisted(() => vi.fn(() => Promise.resolve(new Response('auth.js'))));
vi.mock('@/lib/logger', () => ({ getLogger: () => ({ info }) }));
vi.mock('@/lib/auth', () => ({ handlers: { GET: authGet, POST: vi.fn() } }));

const { GET } = await import('@/app/api/auth/[...nextauth]/route');

const CALLBACK = '/api/auth/callback/discord?code=one-time-code';
const get = (path: string, headers: Record<string, string> = {}) =>
  GET(new NextRequest(`https://music.example.com${path}`, { headers }));

describe('a used sign-in link', () => {
  beforeEach(() => {
    info.mockClear();
    authGet.mockClear();
  });

  it('goes to the sign-in page without reaching Auth.js or touching cookies', async () => {
    const response = await get(CALLBACK, { cookie: '__Secure-authjs.session-token=s' });
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/login?error=Verification');
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(authGet).not.toHaveBeenCalled();
  });

  it('records what asked for it, never the code or the session', async () => {
    await get(CALLBACK, { cookie: 'authjs.session-token=secret', 'user-agent': 'LinkChecker/1' });
    expect(info.mock.calls[0]?.[0]).toMatchObject({
      hasSession: true,
      source: { 'user-agent': 'LinkChecker/1', 'sec-fetch-mode': null },
    });
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/one-time-code|secret/u);
  });

  it.each(['__Secure-authjs.pkce.code_verifier', 'authjs.pkce.code_verifier'])(
    'leaves a real sign-in with %s to Auth.js',
    async (name) => {
      expect(await (await get(CALLBACK, { cookie: `${name}=v` })).text()).toBe('auth.js');
      expect(info).not.toHaveBeenCalled();
    },
  );

  it('leaves the other auth routes alone', async () => {
    expect(await (await get('/api/auth/session')).text()).toBe('auth.js');
  });
});
