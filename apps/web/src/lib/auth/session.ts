import 'server-only';

/**
 * Session helpers for server components and route handlers.
 *
 * Two flavours per need:
 * - `getCurrentUser`: nullable, for UI that renders both states.
 * - `requireUser`: throws `UnauthenticatedError`, for API routes where the
 *   central error handler converts it into a 401 envelope.
 * - `requireUserOrRedirect`: for pages, redirecting to /login with a callback.
 */
import { isAppError, UnauthenticatedError } from '@discord-music/shared';
import { cookies, headers } from 'next/headers';
import { redirect } from 'next/navigation';
import { cache } from 'react';
import { usesRemoteBackend } from '@/lib/backend';
import { callBackend } from '@/lib/data/remote';
import { safeCallbackUrl } from '@/lib/safe-redirect';

import { PAGE_PATH_HEADER, readSessionCookie } from './session-cookie';

export interface SessionUser {
  readonly id: string;
  readonly discordId: string;
  readonly username: string;
  readonly email: string | null | undefined;
  readonly image: string | null | undefined;
}

/**
 * The signed-in user, looked up once per request.
 *
 * With `strategy: 'database'` every `auth()` call is a Postgres round trip
 * (session join user), and one navigation asks from the dashboard layout, the
 * page and any server action on it. React's `cache` collapses them to one
 * lookup per request; it is a request scope, not a cross-request cache, so
 * revocation stays immediate.
 */
export const getCurrentUser = cache(async (): Promise<SessionUser | null> => {
  // Read here as well as in the transport: a visitor without a session cookie
  // is signed out for certain, so public pages answer without a network call.
  const sessionCookie = readSessionCookie(await cookies());
  if (sessionCookie === null) return null;
  if (usesRemoteBackend()) {
    return (await callBackend('GET', 'session')) as SessionUser | null;
  }

  // Loaded on demand: Auth.js needs the database, which the website lacks.
  const { auth } = await import('./index');
  const session = await auth();
  if (!session?.user.id) return null;

  return {
    id: session.user.id,
    discordId: session.user.discordId,
    username: session.user.username,
    email: session.user.email,
    image: session.user.image,
  };
});

/**
 * For public pages: the signed-in user, or `null` when the backend cannot say.
 * The home and sign-in pages must still open while the music server is down.
 */
export async function getVisitor(): Promise<SessionUser | null> {
  try {
    return await getCurrentUser();
  } catch (error) {
    if (isAppError(error) && error.code === 'UPSTREAM_UNAVAILABLE') return null;
    throw error;
  }
}

/** For API routes: throw so the route wrapper returns a structured 401. */
export async function requireUser(): Promise<SessionUser> {
  const user = await getCurrentUser();
  if (user === null) {
    throw new UnauthenticatedError();
  }
  return user;
}

/**
 * For pages: bounce unauthenticated visitors to /login, preserving the target.
 * The page the middleware saw wins over `callbackUrl`: a layout cannot know
 * which page it wraps, and it redirects first.
 */
export async function requireUserOrRedirect(callbackUrl: string): Promise<SessionUser> {
  const user = await getCurrentUser();
  if (user === null) {
    const page = (await headers()).get(PAGE_PATH_HEADER) ?? undefined;
    const target = safeCallbackUrl(page, callbackUrl);
    redirect(`/login?callbackUrl=${encodeURIComponent(target)}`);
  }
  return user;
}

/**
 * Run a loader that talks to Discord as the user, sending them back to
 * re-consent if that link is dead.
 *
 * The dashboard has two independent sessions and they expire on different
 * clocks: our database session lasts 30 days, while Discord's access token
 * lasts a week and its refresh token can be revoked at any time. When the
 * Discord side dies the visitor is still perfectly signed in *here*, so
 * `requireUserOrRedirect` waves them through and the page then throws an
 * `UnauthenticatedError` from the middle of the render — a 500 the user
 * cannot do anything about, on a page that offers no way to reconnect.
 *
 * Reconnecting is the actual remedy, so route them to it. `reauth=1` is what
 * stops /login bouncing an already-signed-in visitor straight back here.
 */
export async function withDiscordLink<T>(callbackUrl: string, load: () => Promise<T>): Promise<T> {
  try {
    return await load();
  } catch (error) {
    if (error instanceof UnauthenticatedError) {
      redirect(`/login?reauth=1&callbackUrl=${encodeURIComponent(callbackUrl)}`);
    }
    throw error;
  }
}
