import 'server-only';

/**
 * Transport for page data when this process is the website on Vercel.
 *
 * Calls the backend through the same secured gateway the middleware uses,
 * carrying only the visitor's session cookie. The backend decides who that is,
 * so nothing here can name a user.
 */
import {
  AppError,
  InternalError,
  UnauthenticatedError,
  UpstreamError,
  type ApiResponse,
} from '@discord-music/shared';
import { cookies, headers } from 'next/headers';

import { readSessionCookie } from '@/lib/auth/session-cookie';
import { DATA_CALL_HEADER, resolveBackend } from '@/lib/backend';

import { decodeData } from './codec';
import type { Operations } from './operations';

const TIMEOUT_MS = 15_000;
/** Operations that wait on Spotify for longer than the rest may take. */
const SLOW_OPERATIONS: ReadonlySet<string> = new Set<keyof Operations>([
  'importSpotifyItem',
  'syncSpotifyPlaylist',
]);
const SLOW_TIMEOUT_MS = 55_000;

function toError(status: number, error: Extract<ApiResponse<never>, { success: false }>['error']) {
  if (error.code === 'UNAUTHENTICATED') return new UnauthenticatedError(error.message);
  // The backend logged the cause; keep it "unexpected" here as well.
  if (error.code === 'INTERNAL' || error.code === 'CONFIGURATION') return new InternalError();
  return new AppError(
    error.code,
    status,
    error.message,
    error.details === undefined ? {} : { details: error.details },
  );
}

export async function callBackend(
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  body?: string,
): Promise<unknown> {
  const [requestHeaders, cookieStore] = await Promise.all([headers(), cookies()]);
  const publicHost = requestHeaders.get('host') ?? '';
  const backend = resolveBackend(publicHost);
  if ('error' in backend) throw new UpstreamError(backend.error);

  const session = readSessionCookie(cookieStore);
  let response: Response;
  let text: string;
  try {
    response = await fetch(new URL(`/api/data/${path}`, backend.origin), {
      method,
      headers: {
        'X-Origin-Secret': backend.secret,
        'X-Public-Host': publicHost,
        [DATA_CALL_HEADER]: '1',
        ...(session === null ? {} : { Cookie: `${session.name}=${session.value}` }),
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body }),
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(SLOW_OPERATIONS.has(path) ? SLOW_TIMEOUT_MS : TIMEOUT_MS),
    });
    text = await response.text();
  } catch (error) {
    throw new UpstreamError('The music server did not answer. Please try again.', {
      cause: error,
    });
  }

  let envelope: ApiResponse<unknown>;
  try {
    envelope = decodeData(text) as ApiResponse<unknown>;
  } catch (error) {
    // The gateway or tunnel answered instead of the app.
    throw new UpstreamError(`The music server answered with status ${String(response.status)}.`, {
      cause: error,
    });
  }
  if (!envelope.success) throw toError(response.status, envelope.error);
  return envelope.data;
}
