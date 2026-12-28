import 'server-only';

/**
 * Discord's callback link works once: finishing a sign-in uses up the cookie it
 * is checked against. Something can still request the link again (a browser
 * extension, a link checker, Back after signing in). Auth.js reports that as a
 * configuration error, so it is answered here instead.
 */
import type { NextRequest } from 'next/server';

import { getLogger } from '@/lib/logger';
import { readSessionCookie } from './session-cookie';

const CHECK_COOKIES = ['__Secure-authjs.pkce.code_verifier', 'authjs.pkce.code_verifier'] as const;

/** What tells a person's browser from a program. Never the URL: it holds the code. */
const SOURCE_HEADERS = ['user-agent', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-purpose'] as const;

/** The answer to a used or expired callback link, or `null` for a usable one. */
export function answerUsedCallback(request: NextRequest): Response | null {
  if (!request.nextUrl.pathname.startsWith('/api/auth/callback/')) return null;
  if (CHECK_COOKIES.some((name) => Boolean(request.cookies.get(name)?.value))) return null;

  const source = Object.fromEntries(
    SOURCE_HEADERS.map((name) => [name, request.headers.get(name)?.slice(0, 200) ?? null]),
  );
  getLogger('auth').info(
    { source, hasSession: readSessionCookie(request.cookies) !== null },
    'Used or expired sign-in link requested',
  );
  // The sign-in page sends a signed-in visitor on to the dashboard. Relative,
  // because this server does not see the website's public address in the URL.
  return new Response(null, {
    status: 302,
    headers: { Location: '/login?error=Verification', 'Cache-Control': 'private, no-store' },
  });
}
