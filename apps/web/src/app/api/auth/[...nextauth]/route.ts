/**
 * Auth.js catch-all route: /api/auth/signin, /callback/discord, /session, etc.
 * All behaviour lives in `@/lib/auth`; this file only connects the handlers.
 */
import type { NextRequest } from 'next/server';

import { handlers } from '@/lib/auth';
import { answerUsedCallback } from '@/lib/auth/used-callback';

export async function GET(request: NextRequest): Promise<Response> {
  return answerUsedCallback(request) ?? (await handlers.GET(request));
}

export const { POST } = handlers;
