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
 *
 * The home page is static, so sending a signed-in visitor on to the dashboard
 * happens here too. That one asks the backend: a stale cookie must not redirect.
 */
import { NextResponse, type NextRequest } from 'next/server';

import { isSignedIn } from '@/lib/auth/edge-session';
import { PAGE_PATH_HEADER, readSessionCookie, SESSION_COOKIES } from '@/lib/auth/session-cookie';
import { VISITOR_HEADERS } from '@/lib/auth/sign-in-device';
import { DATA_CALL_HEADER, resolveBackend, usesRemoteBackend, type Backend } from '@/lib/backend';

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

/**
 * `path` on the website's public origin, or the 503 saying why there is none.
 *
 * Docker's request URL can be 0.0.0.0:3000 even with a public Host. Production
 * redirects must use the configured website, not that address. On Vercel the
 * request URL already is the public one.
 */
function publicUrl(request: NextRequest, path: string, mode: 'pages' | 'off'): URL | NextResponse {
  const configured = mode === 'pages' ? request.nextUrl.origin : process.env.NEXTAUTH_URL;
  if (!configured && process.env.NODE_ENV === 'production') {
    return NextResponse.json({ error: 'Public website URL is not configured.' }, { status: 503 });
  }
  try {
    const url = new URL(path, configured ?? request.url);
    if (
      url.username ||
      url.password ||
      url.hostname === '0.0.0.0' ||
      (process.env.NODE_ENV === 'production' && url.protocol !== 'https:')
    ) {
      return NextResponse.json({ error: 'Public website URL is invalid.' }, { status: 503 });
    }
    return url;
  } catch {
    return NextResponse.json({ error: 'Public website URL is invalid.' }, { status: 503 });
  }
}

/** The redirect from `/` for a visitor with a live session, otherwise `null`. */
async function leaveHome(
  request: NextRequest,
  backend: Backend | null,
): Promise<NextResponse | null> {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  const session = readSessionCookie(request.cookies);
  if (session === null) return null;
  const remote = backend === null ? null : { backend, publicHost: request.nextUrl.host };
  if (!(await isSignedIn(session, remote))) return null;

  const dashboard = publicUrl(request, '/dashboard', backend === null ? 'off' : 'pages');
  // A misconfigured public URL must not take the home page down with it.
  if (dashboard instanceof NextResponse) return null;
  const response = NextResponse.redirect(dashboard, 307);
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

/**
 * Let this app answer, sending dashboard visitors without a cookie to sign in.
 * `backend` is null when this server holds the database itself.
 */
async function servePage(request: NextRequest, backend: Backend | null): Promise<NextResponse> {
  const mode = backend === null ? 'off' : 'pages';
  const { pathname, search } = request.nextUrl;
  if (pathname !== '/dashboard' && !pathname.startsWith('/dashboard/')) {
    if (pathname === '/') {
      const redirect = await leaveHome(request, backend);
      if (redirect !== null) return redirect;
    }
    const response = NextResponse.next();
    response.headers.set('X-Music-Proxy-Mode', mode);
    return response;
  }

  const hasSessionCookie = SESSION_COOKIES.some((name) => request.cookies.has(name));

  if (!hasSessionCookie) {
    const login = publicUrl(request, '/login', mode);
    if (login instanceof NextResponse) return login;
    login.searchParams.set('callbackUrl', pathname + search);
    return NextResponse.redirect(login);
  }

  // An expired session is only found while rendering, which needs to know the
  // page to return to. Always set, so a browser's own value never gets through.
  const headers = new Headers(request.headers);
  headers.set(PAGE_PATH_HEADER, pathname + search);
  return NextResponse.next({ request: { headers } });
}

export async function middleware(request: NextRequest): Promise<NextResponse> {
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

    if (!isBackendPath(request.nextUrl.pathname)) return servePage(request, backend);

    const destination = new URL(request.nextUrl.pathname + request.nextUrl.search, backend.origin);
    const headers = new Headers(request.headers);
    headers.delete('x-origin-secret');
    headers.delete('x-public-host');
    headers.delete(DATA_CALL_HEADER);
    headers.set('X-Origin-Secret', backend.secret);
    headers.set('X-Public-Host', request.nextUrl.host);
    // Where a sign-in came from. Only Vercel knows, and only we may say so.
    for (const { header, source } of VISITOR_HEADERS) {
      headers.delete(header);
      const value = request.headers.get(source);
      if (value !== null) headers.set(header, value);
    }
    const response = NextResponse.rewrite(destination, { request: { headers } });
    response.headers.set('X-Music-Proxy-Mode', 'forward');
    return response;
  }

  // Once cut over, Vercel must never fall back to its legacy direct database
  // routes if an environment variable disappears or a deployment is mis-set.
  if (!localBackend) {
    return NextResponse.json({ error: 'Backend proxy is disabled.' }, { status: 503 });
  }

  return servePage(request, null);
}

export const config = {
  // Built files are public and the same for everyone; Vercel's CDN serves them.
  matcher: ['/((?!_next/static/|_next/image).*)'],
};
