import 'server-only';

/**
 * Sign out from a server action: end the session in the database, then drop
 * the cookie here, because this is the response the browser receives.
 */
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';

import { usesRemoteBackend } from '@/lib/backend';
import { callBackend } from '@/lib/data/remote';

import { readSessionCookie } from './session-cookie';

export async function signOut(): Promise<never> {
  const store = await cookies();
  const session = readSessionCookie(store);
  if (session !== null) {
    if (usesRemoteBackend()) {
      await callBackend('DELETE', 'session');
    } else {
      const { endSession } = await import('@/lib/services/account');
      await endSession(session.value);
    }
    // A `__Secure-` cookie is only replaced by one that is itself secure.
    store.set(session.name, '', {
      httpOnly: true,
      maxAge: 0,
      path: '/',
      sameSite: 'lax',
      secure: session.name.startsWith('__Secure-'),
    });
  }
  redirect('/');
}
