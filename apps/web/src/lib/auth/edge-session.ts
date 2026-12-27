/* eslint-disable no-restricted-syntax -- Edge middleware cannot import the Node-only env loader. */
/** Ask whether a session cookie is still good, from the edge middleware. */
import { DATA_CALL_HEADER, type Backend } from '@/lib/backend';

import type { SessionCookie } from './session-cookie';

/** The home page waits on this, so it gives up quickly and shows the page. */
const SESSION_CHECK_TIMEOUT_MS = 1_500;

interface SessionAnswer {
  readonly success?: unknown;
  readonly data?: { readonly id?: unknown } | null;
}

/**
 * True only when the data server names a user. `remote` is null beside the
 * database, where this server asks itself. Any failure counts as signed out.
 */
export async function isSignedIn(
  session: SessionCookie,
  remote: { readonly backend: Backend; readonly publicHost: string } | null,
): Promise<boolean> {
  try {
    // Fixed loopback, never the request's Host: a visitor chooses that, and
    // this request carries their cookie.
    const origin = remote?.backend.origin ?? `http://127.0.0.1:${process.env.PORT ?? '3000'}`;
    const response = await fetch(new URL('/api/data/session', origin), {
      headers: {
        ...(remote === null
          ? {}
          : { 'X-Origin-Secret': remote.backend.secret, 'X-Public-Host': remote.publicHost }),
        [DATA_CALL_HEADER]: '1',
        Cookie: `${session.name}=${encodeURIComponent(session.value)}`,
      },
      cache: 'no-store',
      // Edge runtimes may reject 'error'; a 3xx is simply not a 200.
      redirect: 'manual',
      signal: AbortSignal.timeout(SESSION_CHECK_TIMEOUT_MS),
    });
    if (response.status !== 200) return false;
    const answer = (await response.json()) as SessionAnswer | null;
    const id = answer?.data?.id;
    return answer?.success === true && typeof id === 'string' && id !== '';
  } catch {
    return false;
  }
}
