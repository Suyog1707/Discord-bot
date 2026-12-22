/** /api/data/session: who is signed in, and signing out, for the website on Vercel. */
import { NotFoundError } from '@discord-music/shared';
import type { NextRequest } from 'next/server';

import { apiSuccess, withErrorHandling } from '@/lib/api';
import { getCurrentUser } from '@/lib/auth/session';
import { readSessionCookie } from '@/lib/auth/session-cookie';
import { DATA_CALL_HEADER } from '@/lib/backend';
import { endSession } from '@/lib/services/account';

export const dynamic = 'force-dynamic';

function requireDataCall(request: NextRequest): void {
  if (request.headers.get(DATA_CALL_HEADER) === null) throw new NotFoundError();
}

export const GET = withErrorHandling('GET /api/data/session', async (request: NextRequest) => {
  requireDataCall(request);
  return apiSuccess(await getCurrentUser(), { headers: { 'Cache-Control': 'no-store' } });
});

export const DELETE = withErrorHandling(
  'DELETE /api/data/session',
  async (request: NextRequest) => {
    requireDataCall(request);
    const session = readSessionCookie(request.cookies);
    if (session !== null) await endSession(session.value);
    return apiSuccess(null);
  },
);
