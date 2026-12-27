import 'server-only';

/**
 * Thin Spotify Web API client: OAuth endpoints, token exchange/refresh, and
 * the read calls the import feature needs. All functions are inert unless
 * SPOTIFY_CLIENT_ID/SECRET are configured — callers gate on
 * `isSpotifyConfigured()` and surface a clear message otherwise.
 */
import {
  UpstreamError,
  fetchSpotify,
  spotifyApiUrl,
  spotifyRequestError,
} from '@discord-music/shared';

import { getEnv } from '@/lib/env';
import { publicUrl } from '@/lib/public-origin';

const ACCOUNTS_BASE = 'https://accounts.spotify.com';

/** Reads for a page: its data call has to end inside 15 seconds. */
const READ_DEADLINE_MS = 8_000;
/** The longest one request may take, however far off the deadline is. */
const ATTEMPT_TIMEOUT_MS = 10_000;

/** Read-only scopes: playlists plus (optional at use) the user's library. */
export const SPOTIFY_SCOPES = 'playlist-read-private playlist-read-collaborative user-library-read';

export function isSpotifyConfigured(): boolean {
  const env = getEnv();
  return env.SPOTIFY_CLIENT_ID !== undefined && env.SPOTIFY_CLIENT_SECRET !== undefined;
}

function credentials(): { id: string; secret: string } {
  const env = getEnv();
  if (env.SPOTIFY_CLIENT_ID === undefined || env.SPOTIFY_CLIENT_SECRET === undefined) {
    throw new UpstreamError(
      'Spotify is not configured. Set SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET.',
    );
  }
  return { id: env.SPOTIFY_CLIENT_ID, secret: env.SPOTIFY_CLIENT_SECRET };
}

export function redirectUri(): string {
  const redirectUri = getEnv().SPOTIFY_REDIRECT_URI;

  if (redirectUri === undefined) {
    throw new UpstreamError('SPOTIFY_REDIRECT_URI is not configured.');
  }

  const configured = new URL(redirectUri);
  const expected = publicUrl('/api/spotify/callback');
  if (configured.href !== expected.href) {
    throw new UpstreamError(
      'SPOTIFY_REDIRECT_URI must match the public website /api/spotify/callback URL.',
    );
  }
  return configured.href;
}

export function authorizeUrl(state: string): string {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: credentials().id,
    scope: SPOTIFY_SCOPES,
    redirect_uri: redirectUri(),
    state,
  });
  return `${ACCOUNTS_BASE}/authorize?${params.toString()}`;
}

export interface SpotifyTokens {
  readonly accessToken: string;
  readonly refreshToken: string;
  readonly expiresAt: Date;
  readonly scopes: string;
}

async function tokenRequest(body: URLSearchParams): Promise<{
  access_token: string;
  refresh_token?: string;
  expires_in: number;
  scope?: string;
}> {
  const { id, secret } = credentials();
  let response: Response;
  let responseText: string;
  try {
    response = await fetch(`${ACCOUNTS_BASE}/api/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`,
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body,
      signal: AbortSignal.timeout(ATTEMPT_TIMEOUT_MS),
    });
    responseText = await response.text();
  } catch (error) {
    throw unanswered(error);
  }

  if (!response.ok) {
    console.error('Spotify token request failed:', {
      status: response.status,
    });

    throw new UpstreamError(`Spotify token request failed (${String(response.status)}).`);
  }

  return JSON.parse(responseText) as {
    access_token: string;
    refresh_token?: string;
    expires_in: number;
    scope?: string;
  };
}

export async function exchangeCode(code: string): Promise<SpotifyTokens> {
  const data = await tokenRequest(
    new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirectUri() }),
  );
  if (data.refresh_token === undefined) {
    throw new UpstreamError('Spotify did not return a refresh token.');
  }
  return {
    accessToken: data.access_token,
    refreshToken: data.refresh_token,
    expiresAt: new Date(Date.now() + data.expires_in * 1000),
    scopes: data.scope ?? SPOTIFY_SCOPES,
  };
}

export async function refreshTokens(refreshToken: string): Promise<SpotifyTokens> {
  const data = await tokenRequest(
    new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
  );
  return {
    accessToken: data.access_token,
    // Spotify usually keeps the refresh token; rotate when it sends a new one.
    refreshToken: data.refresh_token ?? refreshToken,
    expiresAt: new Date(Date.now() + data.expires_in * 1000),
    scopes: data.scope ?? SPOTIFY_SCOPES,
  };
}

const tooSlow = (cause?: unknown): UpstreamError =>
  new UpstreamError('Spotify took too long to answer. Try again shortly.', { cause });

/** A request that got no answer: timed out, or never reached Spotify. */
function unanswered(error: unknown): UpstreamError {
  if (error instanceof UpstreamError) return error;
  return (error as { name?: unknown } | null)?.name === 'TimeoutError'
    ? tooSlow(error)
    : new UpstreamError('Could not reach Spotify. Try again shortly.', { cause: error });
}

/* ------------------------------------------------------------- API reads */

/**
 * An authorised GET of an API path or a `next` URL, waiting out rate limits.
 *
 * @param deadline - Epoch ms. No request starts after it, and none runs past it.
 */
export async function spotifyGet<T>(
  accessToken: string,
  path: string,
  deadline: number = Date.now() + READ_DEADLINE_MS,
): Promise<T> {
  const url = spotifyApiUrl(path.startsWith('/') ? `/v1${path}` : path);
  const send = (): Promise<Response> => {
    const left = deadline - Date.now();
    if (left <= 0) throw tooSlow();
    return fetch(url, {
      headers: { Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(Math.min(left, ATTEMPT_TIMEOUT_MS)),
    });
  };

  let response: Response;
  let responseText: string;
  try {
    response = await fetchSpotify(send, deadline);
    responseText = await response.text();
  } catch (error) {
    throw unanswered(error);
  }

  if (!response.ok) {
    console.error('Spotify API request failed:', {
      status: response.status,
    });

    throw spotifyRequestError(response.status, response.headers.get('retry-after'));
  }

  try {
    return JSON.parse(responseText) as T;
  } catch {
    // The parse error quotes the body, so it is not kept as the cause.
    throw new UpstreamError('Spotify sent an unreadable answer. Try again shortly.');
  }
}

export interface SpotifyProfile {
  readonly id: string;
  readonly display_name: string | null;
  readonly country?: string;
}

export function getProfile(accessToken: string): Promise<SpotifyProfile> {
  return spotifyGet(accessToken, '/me');
}

export interface SpotifyPlaylistSummary {
  readonly id: string;
  readonly name: string;
  readonly snapshot_id: string;
  readonly tracks?: { readonly total: number } | null;
  readonly items?: { readonly total: number } | null;
  readonly owner: { readonly id?: string; readonly display_name: string | null } | null;
  readonly public: boolean | null;
  /** Collaborators may read the items even when someone else owns the playlist. */
  readonly collaborative?: boolean;
}

export async function listPlaylists(
  accessToken: string,
): Promise<readonly SpotifyPlaylistSummary[]> {
  const collected: SpotifyPlaylistSummary[] = [];
  let url: string | null = '/me/playlists?limit=50';
  const seen = new Set<string>();
  // One deadline for all the pages together.
  const deadline = Date.now() + READ_DEADLINE_MS;
  while (url !== null && collected.length < 200) {
    if (seen.has(url)) throw new UpstreamError('Spotify returned repeated playlist pages.');
    seen.add(url);
    const page: { items: (SpotifyPlaylistSummary | null)[]; next: string | null } =
      await spotifyGet(accessToken, url, deadline);
    collected.push(...page.items.filter((item): item is SpotifyPlaylistSummary => item !== null));
    url = page.next;
  }
  return collected.slice(0, 200);
}

export async function getPlaylistMeta(
  accessToken: string,
  playlistId: string,
  deadline?: number,
): Promise<SpotifyPlaylistSummary> {
  return spotifyGet(accessToken, `/playlists/${encodeURIComponent(playlistId)}`, deadline);
}
