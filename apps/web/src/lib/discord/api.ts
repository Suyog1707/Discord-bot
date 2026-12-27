import 'server-only';

/**
 * Discord REST client for the dashboard, acting *as the signed-in user*.
 *
 * Token lifecycle (docs/AUTHENTICATION.md: refresh tokens):
 * - Access + refresh tokens are stored on the Account row by the Auth.js
 *   adapter at sign-in.
 * - `getValidAccessToken` refreshes ahead of expiry (60s skew), persists the
 *   rotated pair, and revokes nothing — Discord rotates refresh tokens on use.
 * - A refused refresh throws `UnauthenticatedError`, which the API layer maps
 *   to 401 so the client knows to re-authenticate.
 */
import {
  UnauthenticatedError,
  UpstreamError,
  RateLimitError,
  CACHE_TTL_SECONDS,
  REDIS_NAMESPACE,
  redisKey,
} from '@discord-music/shared';
import { cache } from 'react';

import { canManageGuild } from '@/lib/discord/permissions';
import { getDb } from '@/lib/db';
import { getEnv } from '@/lib/env';
import { getLogger } from '@/lib/logger';
import { getRedis } from '@/lib/redis';

const DISCORD_API = 'https://discord.com/api/v10';
const TOKEN_URL = `${DISCORD_API}/oauth2/token`;
/** Refresh this many milliseconds before the recorded expiry. */
const EXPIRY_SKEW_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;

export interface DiscordGuildSummary {
  readonly id: string;
  readonly name: string;
  readonly icon: string | null;
  readonly owner: boolean;
  /** Permission bitfield as a decimal string. */
  readonly permissions: string;
}

interface TokenResponse {
  readonly access_token: string;
  readonly refresh_token: string;
  readonly expires_in: number;
  readonly token_type: string;
  readonly scope: string;
}

/**
 * A time-out or network failure, as the error callers already handle. The cause
 * is dropped on purpose: it could carry the token or the request.
 */
function unreachable(): never {
  throw new UpstreamError('Discord is unavailable. Please try again shortly.');
}

/** Discord's 429: temporary, and never a reason to sign in again. */
function rateLimited(response: Response): RateLimitError {
  const retryAfter = Number(response.headers.get('Retry-After') ?? '5');
  return new RateLimitError(Number.isFinite(retryAfter) ? retryAfter : 5);
}

/** `fetch` that cannot hang: the limit covers reading the body too. */
function request(url: string, init: RequestInit): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) }).catch(
    unreachable,
  );
}

/**
 * In-flight refreshes per user.
 *
 * A dashboard page fans out into several parallel requests that all need a
 * token; Discord rotates refresh tokens on use, so two concurrent refreshes
 * with the same token mean the second is rejected and — worse — could
 * overwrite the freshly rotated pair with a dead one. Deduplicating per
 * process closes the common same-instance race; the guarded DB write below
 * protects the cross-instance case.
 */
const inFlightRefreshes = new Map<string, Promise<string>>();

/**
 * Return a currently valid access token for the user, refreshing if needed.
 */
export async function getValidAccessToken(userId: string): Promise<string> {
  const existing = inFlightRefreshes.get(userId);
  if (existing !== undefined) return existing;

  const attempt = refreshIfNeeded(userId).finally(() => {
    inFlightRefreshes.delete(userId);
  });
  inFlightRefreshes.set(userId, attempt);
  return attempt;
}

async function refreshIfNeeded(userId: string): Promise<string> {
  const db = getDb();
  const account = await db.account.findFirst({
    where: { userId, provider: 'discord' },
    select: { id: true, access_token: true, refresh_token: true, expires_at: true },
  });

  if (account?.access_token == null) {
    throw new UnauthenticatedError('Your Discord session is missing. Please sign in again.');
  }

  const expiresAtMs = (account.expires_at ?? 0) * 1000;
  if (expiresAtMs - EXPIRY_SKEW_MS > Date.now()) {
    return account.access_token;
  }

  if (account.refresh_token == null) {
    throw new UnauthenticatedError('Your Discord session has expired. Please sign in again.');
  }

  const env = getEnv();
  const logger = getLogger('discord-api');

  const response = await request(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: env.DISCORD_CLIENT_ID,
      client_secret: env.DISCORD_CLIENT_SECRET,
      grant_type: 'refresh_token',
      refresh_token: account.refresh_token,
    }),
  });

  if (!response.ok) {
    if (response.status >= 500) {
      throw new UpstreamError('Discord is unavailable. Please try again shortly.');
    }

    // The refresh token was not spent, so the user is still signed in.
    if (response.status === 429) throw rateLimited(response);

    // Any other 4xx usually means the refresh token was already used — possibly by a
    // concurrent request on another instance that won the rotation. Re-read
    // once: if a fresh token landed meanwhile, use it instead of failing.
    const rechecked = await db.account.findFirst({
      where: { userId, provider: 'discord' },
      select: { access_token: true, expires_at: true },
    });
    if (
      rechecked?.access_token != null &&
      (rechecked.expires_at ?? 0) * 1000 - EXPIRY_SKEW_MS > Date.now()
    ) {
      return rechecked.access_token;
    }

    logger.warn({ userId, status: response.status }, 'Discord token refresh rejected');
    throw new UnauthenticatedError('Your Discord session has expired. Please sign in again.');
  }

  const token = (await response.json().catch(unreachable)) as TokenResponse;

  // Guarded write: only the request that actually spent this refresh token may
  // persist the rotation. A racer whose token is already stale matches zero
  // rows and cannot clobber the winner's fresh pair.
  await db.account.updateMany({
    where: { id: account.id, refresh_token: account.refresh_token },
    data: {
      access_token: token.access_token,
      refresh_token: token.refresh_token,
      expires_at: Math.floor(Date.now() / 1000) + token.expires_in,
      token_type: token.token_type,
      scope: token.scope,
    },
  });

  logger.debug({ userId }, 'Discord access token refreshed');
  return token.access_token;
}

/** GET against the Discord API as the user, with typed error mapping. */
async function discordFetch<T>(userId: string, path: string): Promise<T> {
  const accessToken = await getValidAccessToken(userId);

  const response = await request(`${DISCORD_API}${path}`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    // Discord guild lists change rarely; our own Redis cache handles reuse.
    cache: 'no-store',
  });

  if (response.status === 401) {
    throw new UnauthenticatedError('Your Discord session has expired. Please sign in again.');
  }
  if (response.status === 429) throw rateLimited(response);
  if (!response.ok) {
    throw new UpstreamError(`Discord API request failed (${String(response.status)}).`);
  }

  return (await response.json().catch(unreachable)) as T;
}

/**
 * Guild-list cache lifetime.
 *
 * This endpoint sits on the render path of every dashboard page, so a short
 * TTL meant most navigations paid a live Discord round trip. Five minutes is
 * safe because the only fact users change and expect to see immediately —
 * whether the bot is in the guild — is read from Postgres in
 * `listServers`/`requireManagedGuild`, not from this payload. Name, icon and
 * permission bits are what is cached here, and those change rarely.
 */
const GUILDS_TTL_MS = CACHE_TTL_SECONDS.MEDIUM * 1000;
/** From this age a copy is still served, and replaced in the background. */
const GUILDS_REFRESH_AFTER_MS = GUILDS_TTL_MS - 60_000;
/** Bound the process-local mirror so a busy instance cannot grow it forever. */
const LOCAL_GUILD_CACHE_MAX = 500;

interface GuildCacheEntry {
  readonly guilds: readonly DiscordGuildSummary[];
  /**
   * When Discord was asked. Both tiers expire from this, never from when a
   * copy was read, or permissions could outlive the TTL twice over.
   */
  readonly fetchedAtMs: number;
  /** A copy is refreshed ahead of expiry once, whether or not that works. */
  refreshStarted?: boolean;
}

/**
 * Process-local mirror of the Redis entry.
 *
 * Redis is optional (unset `REDIS_URL` in development and in small
 * deployments), and without it every navigation hit Discord directly. This
 * tier keeps the dashboard fast in that configuration and spares even the
 * Redis round trip in the configured one.
 */
const localGuildCache = new Map<string, GuildCacheEntry>();

/** Concurrent misses for one user share a single cache read and fetch. */
const inFlightGuildLoads = new Map<string, Promise<readonly DiscordGuildSummary[]>>();
/** And a background refresh shares its Discord call with them. */
const inFlightGuildFetches = new Map<string, Promise<readonly DiscordGuildSummary[]>>();

function isFresh(entry: GuildCacheEntry): boolean {
  const age = Date.now() - entry.fetchedAtMs;
  // A fetch time in the future means the clock moved back: the real age is
  // unknown, so the copy cannot be trusted.
  return age >= 0 && age < GUILDS_TTL_MS;
}

/** Named apart from the earlier list-only key, so that format is never read. */
function guildsCacheKey(userId: string): string {
  return redisKey(REDIS_NAMESPACE.CACHE, 'user-guilds-fetched', userId);
}

function writeLocalGuilds(userId: string, entry: GuildCacheEntry): void {
  if (localGuildCache.size >= LOCAL_GUILD_CACHE_MAX) {
    for (const [key, cached] of localGuildCache) {
      if (!isFresh(cached)) localGuildCache.delete(key);
    }
    // Still full after pruning expired entries: drop the oldest insertion.
    if (localGuildCache.size >= LOCAL_GUILD_CACHE_MAX) {
      const oldest = localGuildCache.keys().next();
      if (oldest.done !== true) localGuildCache.delete(oldest.value);
    }
  }
  localGuildCache.set(userId, entry);
}

function refreshAheadIfDue(userId: string, entry: GuildCacheEntry): void {
  if (entry.refreshStarted === true) return;
  if (Date.now() - entry.fetchedAtMs < GUILDS_REFRESH_AFTER_MS) return;
  entry.refreshStarted = true;
  void fetchFromDiscord(userId).catch((error: unknown) => {
    // The copy in hand is still valid. Only the error's kind is logged.
    getLogger('discord-api').debug(
      { userId, error: error instanceof Error ? error.name : 'unknown' },
      'Background guild list refresh failed',
    );
  });
}

/**
 * Guilds the user belongs to, cached to stay clear of Discord's strict
 * per-user rate limit on this endpoint and off the render critical path.
 *
 * Three tiers, cheapest first: React `cache` (one call per request, even
 * though the layout, the page and `requireManagedGuild` all ask), a
 * process-local TTL map, then Redis when configured.
 */
export const fetchUserGuilds = cache(
  async (userId: string): Promise<readonly DiscordGuildSummary[]> => {
    const local = localGuildCache.get(userId);
    if (local !== undefined) {
      if (isFresh(local)) {
        refreshAheadIfDue(userId, local);
        return local.guilds;
      }
      localGuildCache.delete(userId);
    }

    const existing = inFlightGuildLoads.get(userId);
    if (existing !== undefined) return existing;

    const attempt = loadUserGuilds(userId).finally(() => {
      inFlightGuildLoads.delete(userId);
    });
    inFlightGuildLoads.set(userId, attempt);
    return attempt;
  },
);

async function loadUserGuilds(userId: string): Promise<readonly DiscordGuildSummary[]> {
  const redis = getRedis();

  if (redis !== undefined) {
    try {
      const cached = await redis.get(guildsCacheKey(userId));
      if (cached !== null) {
        const { guilds, fetchedAtMs } = JSON.parse(cached) as Partial<GuildCacheEntry>;
        if (guilds !== undefined && typeof fetchedAtMs === 'number') {
          const entry: GuildCacheEntry = { guilds, fetchedAtMs };
          if (isFresh(entry)) {
            writeLocalGuilds(userId, entry);
            refreshAheadIfDue(userId, entry);
            return guilds;
          }
        }
      }
    } catch {
      // Cache is an optimisation; fall through to the API on any Redis error.
    }
  }

  return fetchFromDiscord(userId);
}

function fetchFromDiscord(userId: string): Promise<readonly DiscordGuildSummary[]> {
  const existing = inFlightGuildFetches.get(userId);
  if (existing !== undefined) return existing;

  const attempt = fetchAndStore(userId).finally(() => {
    inFlightGuildFetches.delete(userId);
  });
  inFlightGuildFetches.set(userId, attempt);
  return attempt;
}

async function fetchAndStore(userId: string): Promise<readonly DiscordGuildSummary[]> {
  const fetchedAtMs = Date.now();
  const guilds = await discordFetch<DiscordGuildSummary[]>(userId, '/users/@me/guilds');
  const summary = guilds.map(({ id, name, icon, owner, permissions }) => ({
    id,
    name,
    icon,
    owner,
    permissions,
  }));
  const entry: GuildCacheEntry = { guilds: summary, fetchedAtMs };

  writeLocalGuilds(userId, entry);

  const redis = getRedis();
  const remainingMs = fetchedAtMs + GUILDS_TTL_MS - Date.now();
  if (redis !== undefined && remainingMs > 0) {
    try {
      await redis.set(guildsCacheKey(userId), JSON.stringify(entry), 'PX', remainingMs);
    } catch {
      // Same: never let the cache break the request.
    }
  }

  return summary;
}

/** Guilds the user can manage on the dashboard (owner, admin, or Manage Server). */
export async function fetchManageableGuilds(
  userId: string,
): Promise<readonly DiscordGuildSummary[]> {
  const guilds = await fetchUserGuilds(userId);
  return guilds.filter((guild) => canManageGuild(guild.permissions, guild.owner));
}
