import { afterEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';

import { middleware } from '../middleware';

afterEach(() => vi.unstubAllEnvs());

describe('Vercel backend proxy', () => {
  it('keeps backend login redirects on the configured public origin', async () => {
    vi.stubEnv('WEB_BACKEND_LOCAL', 'true');
    vi.stubEnv('BACKEND_PROXY_ENABLED', '');
    vi.stubEnv('NEXTAUTH_URL', 'https://music.example.com');
    const response = await middleware(new NextRequest('http://0.0.0.0:3000/dashboard/settings'));
    expect(response.headers.get('location')).toBe(
      'https://music.example.com/login?callbackUrl=%2Fdashboard%2Fsettings',
    );
  });
  it('keeps the original routes only on the explicitly local backend', async () => {
    vi.stubEnv('BACKEND_PROXY_ENABLED', '');
    vi.stubEnv('WEB_BACKEND_LOCAL', 'true');
    const response = await middleware(new NextRequest('https://music.example.com/api/health'));
    expect(response.headers.get('x-middleware-next')).toBe('1');
    expect(response.headers.get('x-music-proxy-mode')).toBe('off');
    expect(
      (await middleware(new NextRequest('https://music.example.com/dashboard'))).headers.get(
        'location',
      ),
    ).toContain('/login?callbackUrl=%2Fdashboard');
  });

  it('fails closed on Vercel when proxy mode is absent or conflicts', async () => {
    vi.stubEnv('BACKEND_PROXY_ENABLED', '');
    vi.stubEnv('WEB_BACKEND_LOCAL', '');
    expect((await middleware(new NextRequest('https://music.example.com/api/health'))).status).toBe(
      503,
    );

    vi.stubEnv('BACKEND_PROXY_ENABLED', 'true');
    vi.stubEnv('WEB_BACKEND_LOCAL', 'true');
    expect((await middleware(new NextRequest('https://music.example.com/api/health'))).status).toBe(
      503,
    );
  });

  it('fails closed when enabled without a valid backend or secret', async () => {
    vi.stubEnv('BACKEND_PROXY_ENABLED', 'true');
    vi.stubEnv('WEB_BACKEND_LOCAL', '');
    vi.stubEnv('BACKEND_PROXY_URL', 'https://device.tailnet.ts.net');
    vi.stubEnv('ORIGIN_SECRET', '');
    expect((await middleware(new NextRequest('https://music.example.com/'))).status).toBe(503);

    vi.stubEnv('ORIGIN_SECRET', 'test-secret');
    vi.stubEnv('BACKEND_PROXY_URL', 'http://device.tailnet.ts.net');
    expect((await middleware(new NextRequest('https://music.example.com/'))).status).toBe(503);
    vi.stubEnv('BACKEND_PROXY_URL', 'https://music.example.com');
    expect((await middleware(new NextRequest('https://music.example.com/'))).status).toBe(503);
    vi.stubEnv('BACKEND_PROXY_URL', 'https://user:pass@device.tailnet.ts.net');
    expect((await middleware(new NextRequest('https://music.example.com/'))).status).toBe(503);
  });

  it('forwards data requests with trusted gateway headers', async () => {
    vi.stubEnv('BACKEND_PROXY_ENABLED', 'true');
    vi.stubEnv('WEB_BACKEND_LOCAL', '');
    vi.stubEnv('BACKEND_PROXY_URL', 'https://device.tailnet.ts.net/copied/path?unused=1#fragment');
    vi.stubEnv('ORIGIN_SECRET', 'server-secret');

    const response = await middleware(
      new NextRequest('https://music.example.com/api/health?probe=1', {
        headers: {
          'x-origin-secret': 'visitor-secret',
          'x-public-host': 'attacker.example',
          'x-music-data-call': '1',
        },
      }),
    );
    expect(response.headers.get('x-middleware-rewrite')).toBe(
      'https://device.tailnet.ts.net/api/health?probe=1',
    );
    expect(response.headers.get('x-music-proxy-mode')).toBe('forward');
    expect(response.headers.get('x-middleware-request-x-origin-secret')).toBe('server-secret');
    expect(response.headers.get('x-middleware-request-x-public-host')).toBe('music.example.com');
    expect(response.headers.get('x-origin-secret')).toBeNull();
    // Only our own page rendering may use the private data endpoint.
    expect(response.headers.get('x-middleware-override-headers')).not.toContain('x-music-data');
    expect(
      (await middleware(new NextRequest('https://music.example.com/invite?guild=1'))).headers.get(
        'x-middleware-rewrite',
      ),
    ).toBe('https://device.tailnet.ts.net/invite?guild=1');
    expect(
      (await middleware(new NextRequest('https://music.example.com/%61pi/health'))).headers.get(
        'x-music-proxy-mode',
      ),
    ).toBe('forward');
  });

  it('serves every page from Vercel', async () => {
    vi.stubEnv('BACKEND_PROXY_ENABLED', 'true');
    vi.stubEnv('WEB_BACKEND_LOCAL', '');
    vi.stubEnv('NEXTAUTH_URL', '');
    vi.stubEnv('BACKEND_PROXY_URL', 'https://device.tailnet.ts.net');
    vi.stubEnv('ORIGIN_SECRET', 'server-secret');

    for (const path of ['/', '/login', '/icon.svg', '/apiary']) {
      const response = await middleware(new NextRequest(`https://music.example.com${path}`));
      expect(response.headers.get('x-middleware-next')).toBe('1');
      expect(response.headers.get('x-middleware-rewrite')).toBeNull();
      expect(response.headers.get('x-music-proxy-mode')).toBe('pages');
    }
    expect(
      (await middleware(new NextRequest('https://music.example.com/dashboard'))).headers.get(
        'location',
      ),
    ).toBe('https://music.example.com/login?callbackUrl=%2Fdashboard');
  });
});
