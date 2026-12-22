/* eslint-disable no-restricted-syntax -- Shared with the edge middleware, which cannot import the Node-only env loader. */
/**
 * Where the data lives.
 *
 * The same app runs in two places. On Vercel it is the website: it renders
 * pages and owns no data. On the server it sits next to PostgreSQL and Redis
 * and answers `/api/*`. `BACKEND_PROXY_ENABLED=true` marks the Vercel side.
 */

/** Marks a request made by our own page rendering, never by a browser. */
export const DATA_CALL_HEADER = 'x-music-data-call';

export interface Backend {
  readonly origin: string;
  readonly secret: string;
}

/** True on Vercel, where pages must fetch their data from the backend. */
export function usesRemoteBackend(): boolean {
  return process.env.BACKEND_PROXY_ENABLED === 'true';
}

/**
 * The backend's HTTPS origin and gateway secret, or why they are unusable.
 * A partial configuration is an error rather than a fallback, so Vercel can
 * never quietly start using a database of its own.
 */
export function resolveBackend(publicHost: string): Backend | { readonly error: string } {
  const backendUrl = process.env.BACKEND_PROXY_URL;
  const secret = process.env.ORIGIN_SECRET;
  if (!backendUrl || !secret) return { error: 'Backend proxy is not configured.' };

  let backend: URL;
  try {
    backend = new URL(backendUrl);
  } catch {
    return { error: 'Backend proxy URL is invalid.' };
  }
  if (backend.protocol !== 'https:') return { error: 'Backend proxy URL must use HTTPS.' };
  if (backend.username || backend.password) {
    return { error: 'Backend proxy URL cannot contain credentials.' };
  }
  if (backend.host === publicHost) {
    return { error: 'Backend proxy URL must differ from the public website host.' };
  }
  // Only the origin: a pasted path or query must not prefix every request.
  return { origin: backend.origin, secret };
}
