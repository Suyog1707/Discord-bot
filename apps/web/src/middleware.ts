/* eslint-disable no-restricted-syntax -- Edge middleware cannot import the Node-only env loader. */
/**
 * Edge middleware guarding the dashboard and forwarding data requests.
 *
 * On Vercel every page is rendered by Vercel; only the paths in
 * `isBackendPath` go to the server that holds the database and the bots.
 *
 * Database sessions cannot be verified here — the edge runtime has no Prisma —
 * so this performs only a fast cookie-presence check to bounce obviously
 * unauthenticated visitors before any server work. The authoritative check
 * runs in the dashboard layout via `requireUserOrRedirect`, which validates
 * the session against the database. A forged cookie gets past the middleware
 * and is rejected there.
 */
import { NextResponse, type NextRequest } from 'next/server';

import { SESSION_COOKIES } from '@/lib/auth/session-cookie';
import { DATA_CALL_HEADER, resolveBackend, usesRemoteBackend } from '@/lib/backend';

/** Routes that need the database or bot secrets: the API and the bot invite. */
function isBackendPath(rawPathname: string): boolean {
  let pathname = rawPathname;
  try {
    // Next matches routes on the decoded path, so `/%61pi` is the API as well.
    pathname = decodeURIComponent(rawPathname);
  } catch {
    // Malformed escapes match no route; the page renderer answers them.
  }
  return pathname === '/api' || pathname.startsWith('/api/') || pathname === '/invite';
}

/** Let this app answer, sending dashboard visitors without a cookie to sign in. */
function servePage(request: NextRequest, mode: 'pages' | 'off'): NextResponse {
  if (
    request.nextUrl.pathname !== '/dashboard' &&
    !request.nextUrl.pathname.startsWith('/dashboard/')
  ) {
    const response = NextResponse.next();
    response.headers.set('X-Music-Proxy-Mode', mode);
    return response;
  }

  const hasSessionCookie = SESSION_COOKIES.some((name) => request.cookies.has(name));

  if (!hasSessionCookie) {
    // Docker's request URL can be 0.0.0.0:3000 even with a public Host.
    // Production redirects must use the configured website, not that address.
    // On Vercel the request URL already is the public one.
    const configured = mode === 'pages' ? request.nextUrl.origin : process.env.NEXTAUTH_URL;
    if (!configured && process.env.NODE_ENV === 'production') {
      return NextResponse.json({ error: 'Public website URL is not configured.' }, { status: 503 });
    }
    let login: URL;
    try {
      login = new URL('/login', configured ?? request.url);
      if (
        login.username ||
        login.password ||
        login.hostname === '0.0.0.0' ||
        (process.env.NODE_ENV === 'production' && login.protocol !== 'https:')
      ) {
        return NextResponse.json({ error: 'Public website URL is invalid.' }, { status: 503 });
      }
    } catch {
      return NextResponse.json({ error: 'Public website URL is invalid.' }, { status: 503 });
    }
    login.searchParams.set('callbackUrl', request.nextUrl.pathname + request.nextUrl.search);
    return NextResponse.redirect(login);
  }

  return NextResponse.next();
}

export function middleware(request: NextRequest): NextResponse {
  const localBackend = process.env.WEB_BACKEND_LOCAL === 'true';
  const proxyEnabled = usesRemoteBackend();
  if (localBackend && proxyEnabled) {
    return NextResponse.json({ error: 'Conflicting web backend modes.' }, { status: 503 });
  }

  // A partly configured website fails closed on every path, instead of
  // rendering pages whose data requests cannot work.
  if (proxyEnabled) {
    const backend = resolveBackend(request.nextUrl.host);
    if ('error' in backend) return NextResponse.json(backend, { status: 503 });

    if (!isBackendPath(request.nextUrl.pathname)) return servePage(request, 'pages');

    const destination = new URL(request.nextUrl.pathname + request.nextUrl.search, backend.origin);
    const headers = new Headers(request.headers);
    headers.delete('x-origin-secret');
    headers.delete('x-public-host');
    headers.delete(DATA_CALL_HEADER);
    headers.set('X-Origin-Secret', backend.secret);
    headers.set('X-Public-Host', request.nextUrl.host);
    const response = NextResponse.rewrite(destination, { request: { headers } });
    response.headers.set('X-Music-Proxy-Mode', 'forward');
    return response;
  }

  // Once cut over, Vercel must never fall back to its legacy direct database
  // routes if an environment variable disappears or a deployment is mis-set.
  if (!localBackend) {
    return NextResponse.json({ error: 'Backend proxy is disabled.' }, { status: 503 });
  }

  return servePage(request, 'off');
}

export const config = {
  // Built files are public and the same for everyone; Vercel's CDN serves them.
  matcher: ['/((?!_next/static/|_next/image).*)'],
};
