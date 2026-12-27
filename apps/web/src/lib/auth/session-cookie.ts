/**
 * Auth.js session cookie names. Free of server-only imports because the edge
 * middleware needs them too.
 */

/** The secure prefix is used behind HTTPS, so it wins when both are present. */
export const SESSION_COOKIES = ['__Secure-authjs.session-token', 'authjs.session-token'] as const;

/** The dashboard page being rendered, set by the middleware for `requireUserOrRedirect`. */
export const PAGE_PATH_HEADER = 'x-page-path';

interface CookieReader {
  get(name: string): { readonly value: string } | undefined;
}

export interface SessionCookie {
  readonly name: string;
  readonly value: string;
}

export function readSessionCookie(cookies: CookieReader): SessionCookie | null {
  for (const name of SESSION_COOKIES) {
    const value = cookies.get(name)?.value;
    if (value !== undefined && value !== '') return { name, value };
  }
  return null;
}
