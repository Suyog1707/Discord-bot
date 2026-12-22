/** POST /api/data/:operation: page data for the website on Vercel (see `lib/data`). */
import { NotFoundError, ValidationError } from '@discord-music/shared';
import { NextResponse, type NextRequest } from 'next/server';

import { withErrorHandling } from '@/lib/api';
import { requireUser } from '@/lib/auth/session';
import { readSessionCookie } from '@/lib/auth/session-cookie';
import { DATA_CALL_HEADER } from '@/lib/backend';
import { decodeData, encodeData } from '@/lib/data/codec';
import { runOperation } from '@/lib/data/operations';

export const dynamic = 'force-dynamic';

export const POST = withErrorHandling(
  'POST /api/data/:operation',
  async (request: NextRequest, context: { params: Promise<{ operation: string }> }) => {
    // The middleware strips this header from browsers, so only page rendering has it.
    if (request.headers.get(DATA_CALL_HEADER) === null) throw new NotFoundError();
    const user = await requireUser();
    const { operation } = await context.params;

    let args: unknown;
    try {
      args = decodeData(await request.text());
    } catch {
      throw new ValidationError();
    }
    const sessionToken = readSessionCookie(request.cookies)?.value ?? null;
    const result = await runOperation(operation, { userId: user.id, sessionToken }, args);
    return new NextResponse(encodeData({ success: true, data: result }), {
      headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
    });
  },
);
