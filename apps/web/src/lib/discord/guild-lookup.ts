import 'server-only';

/**
 * Role and member names for one server, read with the bot token.
 *
 * The user's OAuth token cannot list either, so these two endpoints are the
 * only ones called here. Nothing in this module checks who is asking: every
 * caller must have passed `requireManagedGuild` for the guild first (see
 * `lib/services/guilds.ts`).
 */
import { createHash } from 'node:crypto';

import {
  CACHE_TTL_SECONDS,
  RateLimitError,
  REDIS_NAMESPACE,
  redisKey,
  SNOWFLAKE_PATTERN,
  UpstreamError,
  ValidationError,
  z,
} from '@discord-music/shared';

import { discordAvatarUrl } from '@/lib/discord/cdn';
import { getEnv } from '@/lib/env';
import { getLogger } from '@/lib/logger';
import { getReadyRedis } from '@/lib/redis';

const DISCORD_API = 'https://discord.com/api/v10';
const REQUEST_TIMEOUT_MS = 3_000;
const ROLES_TTL_SECONDS = 60;
const MEMBERS_TTL_SECONDS = CACHE_TTL_SECONDS.SHORT;
const MEMBER_LIMIT = 10;
const DEFAULT_RETRY_AFTER_SECONDS = 5;
const UNAVAILABLE = 'Role and member names are not available right now.';

export interface GuildRole {
  readonly id: string;
  readonly name: string;
  /** `#rrggbb`, or null for a role with no colour. */
  readonly color: string | null;
}

export interface GuildMemberMatch {
  readonly id: string;
  readonly name: string;
  readonly avatar: string;
}

type Lookup = 'roles' | 'members';

// Only the fields used; `z.object` drops everything else Discord sends.
const discordRolesSchema = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    color: z.number().int().min(0).max(0xffffff),
    position: z.number().int(),
    tags: z.object({ bot_id: z.string().optional() }).optional(),
  }),
);

const discordMembersSchema = z.array(
  z.object({
    nick: z.string().nullish(),
    user: z.object({
      id: z.string().regex(SNOWFLAKE_PATTERN),
      username: z.string(),
      global_name: z.string().nullish(),
      avatar: z.string().nullish(),
      bot: z.boolean().optional(),
    }),
  }),
);

const cachedRolesSchema = z.array(
  z.object({ id: z.string(), name: z.string(), color: z.string().nullable() }),
);
const cachedMembersSchema = z.array(
  z.object({ id: z.string(), name: z.string(), avatar: z.string() }),
);

/** When each `lookup:guild` may call Discord again (this process only). */
const pausedUntil = new Map<string, number>();
let globalPausedUntil = 0;

const inFlight = new Map<string, Promise<unknown>>();

export async function listGuildRoles(guildId: string): Promise<readonly GuildRole[]> {
  assertGuildId(guildId);
  return cached({
    key: redisKey(REDIS_NAMESPACE.CACHE, 'guild-roles', guildId),
    ttlSeconds: ROLES_TTL_SECONDS,
    schema: cachedRolesSchema,
    load: async () => {
      const roles = await discordGet(
        'roles',
        guildId,
        `/guilds/${guildId}/roles`,
        discordRolesSchema,
      );
      return (
        roles
          // @everyone shares the guild's id; a bot's own role cannot be given out.
          .filter((role) => role.id !== guildId && role.tags?.bot_id === undefined)
          .sort((a, b) => b.position - a.position || a.id.localeCompare(b.id))
          .map((role) => ({
            id: role.id,
            name: role.name,
            color: role.color === 0 ? null : `#${role.color.toString(16).padStart(6, '0')}`,
          }))
      );
    },
  });
}

/** Up to ten people whose name starts with `query`. Bots are left out. */
export async function searchGuildMembers(
  guildId: string,
  query: string,
): Promise<readonly GuildMemberMatch[]> {
  assertGuildId(guildId);
  const normalised = query.trim().toLowerCase();
  const hash = createHash('sha256').update(normalised).digest('hex');
  return cached({
    key: redisKey(REDIS_NAMESPACE.CACHE, 'guild-members', guildId, hash),
    ttlSeconds: MEMBERS_TTL_SECONDS,
    schema: cachedMembersSchema,
    load: async () => {
      const search = new URLSearchParams({ query: normalised, limit: String(MEMBER_LIMIT) });
      const members = await discordGet(
        'members',
        guildId,
        `/guilds/${guildId}/members/search?${search.toString()}`,
        discordMembersSchema,
      );
      return members
        .filter((member) => member.user.bot !== true)
        .slice(0, MEMBER_LIMIT)
        .map(({ nick, user }) => ({
          id: user.id,
          name: nick ?? user.global_name ?? user.username,
          avatar: discordAvatarUrl({ id: user.id, avatar: user.avatar ?? null }),
        }));
    },
  });
}

function assertGuildId(guildId: string): void {
  if (!SNOWFLAKE_PATTERN.test(guildId)) throw new ValidationError('Invalid server ID.');
}

/** Redis copy if there is one, else `load`; concurrent callers share the work. */
function cached<T>({
  key,
  ttlSeconds,
  schema,
  load,
}: {
  key: string;
  ttlSeconds: number;
  schema: z.ZodType<T>;
  load: () => Promise<T>;
}): Promise<T> {
  const existing = inFlight.get(key);
  if (existing !== undefined) return existing as Promise<T>;

  const attempt = (async () => {
    const redis = await getReadyRedis().catch(() => undefined);
    if (redis !== undefined) {
      try {
        const raw = await redis.get(key);
        if (raw !== null) {
          const parsed = schema.safeParse(JSON.parse(raw));
          if (parsed.success) return parsed.data;
        }
      } catch {
        // Unreadable or unreachable cache: ask Discord.
      }
    }

    // A failure throws out of here, so it is never cached.
    const value = await load();

    if (redis !== undefined) {
      try {
        await redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
      } catch {
        // The cache never breaks the request.
      }
    }
    return value;
  })().finally(() => {
    inFlight.delete(key);
  });

  inFlight.set(key, attempt);
  return attempt;
}

/** GET with the bot token. Nothing from the request or response body is logged. */
async function discordGet<T>(
  lookup: Lookup,
  guildId: string,
  path: string,
  schema: z.ZodType<T>,
): Promise<T> {
  const pauseKey = `${lookup}:${guildId}`;
  const now = Date.now();
  const until = Math.max(globalPausedUntil, pausedUntil.get(pauseKey) ?? 0);
  if (until > now) throw new RateLimitError(Math.ceil((until - now) / 1000));

  const { BOT_TOKEN } = getEnv();
  if (BOT_TOKEN === undefined) throw new UpstreamError(UNAVAILABLE);

  let response: Response;
  try {
    response = await fetch(`${DISCORD_API}${path}`, {
      headers: { Authorization: `Bot ${BOT_TOKEN}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      cache: 'no-store',
      redirect: 'error',
    });
  } catch {
    // The cause is dropped on purpose: it could carry the request.
    throw unavailable(lookup, guildId, null);
  }

  if (response.status === 429) throw pause(pauseKey, response.headers);
  if (!response.ok) throw unavailable(lookup, guildId, response.status);

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw unavailable(lookup, guildId, response.status);
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) throw unavailable(lookup, guildId, response.status);
  return parsed.data;
}

function unavailable(lookup: Lookup, guildId: string, status: number | null): UpstreamError {
  getLogger('discord-api').warn({ lookup, guildId, status }, 'Discord name lookup failed');
  return new UpstreamError(UNAVAILABLE);
}

/** Remember how long Discord asked us to wait, and build the error for it. */
function pause(pauseKey: string, headers: Headers): RateLimitError {
  const header = Number(headers.get('Retry-After') ?? Number.NaN);
  const seconds = Number.isFinite(header)
    ? Math.max(1, Math.ceil(header))
    : DEFAULT_RETRY_AFTER_SECONDS;
  const now = Date.now();
  const until = now + seconds * 1000;

  if (headers.has('X-RateLimit-Global')) {
    globalPausedUntil = Math.max(globalPausedUntil, until);
  } else {
    for (const [key, expires] of pausedUntil) {
      if (expires <= now) pausedUntil.delete(key);
    }
    pausedUntil.set(pauseKey, until);
  }
  return new RateLimitError(seconds);
}
