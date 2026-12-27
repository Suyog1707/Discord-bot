import 'server-only';

/**
 * Role and member names for one server, read with the bot token.
 *
 * The user's OAuth token cannot read either, so three endpoints are called
 * here: the roles, the member search and one member by id. Nothing in this
 * module checks who is asking: every caller must have passed
 * `requireManagedGuild` for the guild first (see `lib/services/guilds.ts`).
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
const LOOKUP_TTL_SECONDS = CACHE_TTL_SECONDS.MEDIUM;
const LOOKUP_MAX_IDS = 50;
const LOOKUP_AT_ONCE = 3;
/** For a whole batch of ids; whatever is not asked by then stays unknown. */
const LOOKUP_DEADLINE_MS = 8_000;
/** After a 401 or 403, long enough that refusals cannot add up to a block. */
const REFUSED_PAUSE_MS = 60_000;
const CACHE_TIMEOUT_MS = 1_000;
/** Discord's JSON codes that mean the person is not there any more. */
const GONE_CODES: ReadonlySet<number> = new Set([10007, 10013]);
const UNAVAILABLE = 'Role and member names are not available right now.';
/** The limit is on our bot token, so the reader is not told to slow down. */
const BUSY = 'Discord is busy. Please try again shortly.';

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

/** What Discord says about one saved id. */
export type GuildMemberLookup =
  | ({ readonly status: 'member' } & GuildMemberMatch)
  | { readonly id: string; readonly status: 'left' }
  /** Discord could not be asked, or did not give a usable answer. */
  | { readonly id: string; readonly status: 'unknown' };

type Lookup = 'roles' | 'members' | 'member';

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

const discordMemberSchema = z.object({
  nick: z.string().nullish(),
  user: z.object({
    id: z.string().regex(SNOWFLAKE_PATTERN),
    username: z.string(),
    global_name: z.string().nullish(),
    avatar: z.string().nullish(),
    bot: z.boolean().optional(),
  }),
});
const discordMembersSchema = z.array(discordMemberSchema);
const discordErrorSchema = z.object({ code: z.number() });

const cachedRolesSchema = z.array(
  z.object({ id: z.string(), name: z.string(), color: z.string().nullable() }),
);
const cachedMembersSchema = z.array(
  z.object({ id: z.string(), name: z.string(), avatar: z.string() }),
);
// `unknown` is not here: it is never cached.
const cachedLookupSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('member'), id: z.string(), name: z.string(), avatar: z.string() }),
  z.object({ status: z.literal('left'), id: z.string() }),
]);

/** When each `lookup:guild` may call Discord again (this process only). */
const pausedUntil = new Map<string, number>();
let globalPausedUntil = 0;
/** The same, after Discord refused us: `lookup:guild`, or everything. */
const refusedUntil = new Map<string, number>();
let globalRefusedUntil = 0;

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
        .map(memberView);
    },
  });
}

function memberView({ nick, user }: z.output<typeof discordMemberSchema>): GuildMemberMatch {
  return {
    id: user.id,
    name: nick ?? user.global_name ?? user.username,
    avatar: discordAvatarUrl({ id: user.id, avatar: user.avatar ?? null }),
  };
}

/** One answer per id, and whether Discord said to slow down or refused. */
interface Looked {
  readonly result: GuildMemberLookup;
  readonly stop: boolean;
}

const lookupsInFlight = new Map<string, Promise<Looked>>();

/**
 * Who each id is in this server, one answer per distinct id, in order. Only the
 * first fifty are looked at. Failures at Discord never throw: those ids come
 * back as `unknown`.
 */
export async function lookUpGuildMembers(
  guildId: string,
  ids: readonly string[],
): Promise<readonly GuildMemberLookup[]> {
  assertGuildId(guildId);
  const deadline = Date.now() + LOOKUP_DEADLINE_MS;
  const unique = [...new Set(ids)].slice(0, LOOKUP_MAX_IDS);
  const results = new Map<string, GuildMemberLookup>();
  // An id that is not a snowflake never reaches a URL or a key.
  const valid = unique.filter((id) => SNOWFLAKE_PATTERN.test(id));
  const keyOf = (id: string) => redisKey(REDIS_NAMESPACE.CACHE, 'guild-member', guildId, id);

  const redis = valid.length === 0 ? undefined : await readyCache();
  if (redis !== undefined) {
    try {
      const copies = await withinCacheLimit(redis.mget(...valid.map(keyOf)));
      for (const [index, id] of valid.entries()) {
        const copy = parseLookup(copies[index]);
        if (copy?.id === id) results.set(id, copy);
      }
    } catch {
      // Unreachable cache: ask Discord.
    }
  }

  const lookUp = (id: string): Promise<Looked> => {
    const key = keyOf(id);
    const existing = lookupsInFlight.get(key);
    if (existing !== undefined) return existing;

    const attempt = (async () => {
      const looked = await fetchMember(guildId, id, deadline);
      if (redis !== undefined && looked.result.status !== 'unknown') {
        writeCache(redis, key, looked.result, LOOKUP_TTL_SECONDS);
      }
      return looked;
    })().finally(() => {
      lookupsInFlight.delete(key);
    });
    lookupsInFlight.set(key, attempt);
    return attempt;
  };

  const waiting = valid.filter((id) => !results.has(id));
  let stopped = false;
  const work = async () => {
    for (;;) {
      const pauseKey = `member:${guildId}`;
      if (stopped || Date.now() >= deadline) return;
      if (pausedFor(pauseKey) > 0 || isRefused(pauseKey)) return;
      const id = waiting.shift();
      if (id === undefined) return;
      const looked = await lookUp(id);
      results.set(id, looked.result);
      stopped ||= looked.stop;
    }
  };
  await Promise.all(Array.from({ length: LOOKUP_AT_ONCE }, work));

  const answers = unique.map(
    (id): GuildMemberLookup => results.get(id) ?? { id, status: 'unknown' },
  );
  const unknown = answers.filter((answer) => answer.status === 'unknown').length;
  if (unknown > 0) {
    getLogger('discord-api').warn(
      { lookup: 'member', guildId, unknown },
      'Discord member lookups left without an answer',
    );
  }
  return answers;
}

function parseLookup(raw: string | null | undefined): GuildMemberLookup | undefined {
  if (raw == null) return undefined;
  try {
    return cachedLookupSchema.safeParse(JSON.parse(raw)).data;
  } catch {
    return undefined;
  }
}

/** Ask about one member. Never throws for anything Discord does. */
async function fetchMember(guildId: string, id: string, deadline: number): Promise<Looked> {
  const unknown: Looked = { result: { id, status: 'unknown' }, stop: false };
  const { BOT_TOKEN } = getEnv();
  const timeLeft = deadline - Date.now();
  if (BOT_TOKEN === undefined || timeLeft <= 0) return unknown;

  try {
    const response = await botFetch(
      BOT_TOKEN,
      `/guilds/${guildId}/members/${id}`,
      Math.min(REQUEST_TIMEOUT_MS, timeLeft),
    );
    if (response.status === 429) {
      pause(`member:${guildId}`, response.headers);
      return { ...unknown, stop: true };
    }
    if (response.status === 401 || response.status === 403) {
      refuse(`member:${guildId}`, response.status);
      return { ...unknown, stop: true };
    }
    if (response.status === 404) {
      const error = discordErrorSchema.safeParse(await response.json());
      return error.success && GONE_CODES.has(error.data.code)
        ? { result: { id, status: 'left' }, stop: false }
        : unknown;
    }
    if (!response.ok) return unknown;
    const member = discordMemberSchema.safeParse(await response.json());
    if (!member.success || member.data.user.id !== id) return unknown;
    return { result: { status: 'member', ...memberView(member.data) }, stop: false };
  } catch {
    // Timed out, unreachable or unreadable. The cause could carry the request.
    return unknown;
  }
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
    const redis = await readyCache();
    if (redis !== undefined) {
      try {
        const raw = await withinCacheLimit(redis.get(key));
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

    if (redis !== undefined) writeCache(redis, key, value, ttlSeconds);
    return value;
  })().finally(() => {
    inFlight.delete(key);
  });

  inFlight.set(key, attempt);
  return attempt;
}

/**
 * Give up on the cache after a second: a Redis that is connected but silent
 * must not hold a lookup. A late failure is already handled by the race.
 */
function withinCacheLimit<T>(work: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Cache timed out'));
    }, CACHE_TIMEOUT_MS);
  });
  return Promise.race([work, limit]).finally(() => {
    clearTimeout(timer);
  });
}

function readyCache() {
  return withinCacheLimit(getReadyRedis()).catch(() => undefined);
}

/** Never awaited: nobody waits for a copy to be stored. */
function writeCache(
  redis: NonNullable<Awaited<ReturnType<typeof getReadyRedis>>>,
  key: string,
  value: unknown,
  ttlSeconds: number,
): void {
  withinCacheLimit(redis.set(key, JSON.stringify(value), 'EX', ttlSeconds)).catch(() => {
    // The cache never breaks the request.
  });
}

function isRefused(pauseKey: string): boolean {
  return Math.max(globalRefusedUntil, refusedUntil.get(pauseKey) ?? 0) > Date.now();
}

/** A 401 is the token itself, so it stops everything; a 403 one server's lookup. */
function refuse(pauseKey: string, status: 401 | 403): void {
  const now = Date.now();
  if (status === 401) {
    globalRefusedUntil = now + REFUSED_PAUSE_MS;
    return;
  }
  for (const [key, expires] of refusedUntil) {
    if (expires <= now) refusedUntil.delete(key);
  }
  refusedUntil.set(pauseKey, now + REFUSED_PAUSE_MS);
}

/** Milliseconds until this lookup may call Discord again; zero or less if now. */
function pausedFor(pauseKey: string): number {
  return Math.max(globalPausedUntil, pausedUntil.get(pauseKey) ?? 0) - Date.now();
}

/** The one way the bot token leaves this module. */
function botFetch(token: string, path: string, timeoutMs: number): Promise<Response> {
  return fetch(`${DISCORD_API}${path}`, {
    headers: { Authorization: `Bot ${token}` },
    signal: AbortSignal.timeout(timeoutMs),
    cache: 'no-store',
    redirect: 'error',
  });
}

/** GET with the bot token. Nothing from the request or response body is logged. */
async function discordGet<T>(
  lookup: Lookup,
  guildId: string,
  path: string,
  schema: z.ZodType<T>,
): Promise<T> {
  const pauseKey = `${lookup}:${guildId}`;
  if (isRefused(pauseKey)) throw new UpstreamError(UNAVAILABLE);
  const wait = pausedFor(pauseKey);
  if (wait > 0) throw new RateLimitError(Math.ceil(wait / 1000), BUSY);

  const { BOT_TOKEN } = getEnv();
  if (BOT_TOKEN === undefined) throw new UpstreamError(UNAVAILABLE);

  let response: Response;
  try {
    response = await botFetch(BOT_TOKEN, path, REQUEST_TIMEOUT_MS);
  } catch {
    // The cause is dropped on purpose: it could carry the request.
    throw unavailable(lookup, guildId, null);
  }

  if (response.status === 429) throw pause(pauseKey, response.headers);
  if (response.status === 401 || response.status === 403) refuse(pauseKey, response.status);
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
  return new RateLimitError(seconds, BUSY);
}
