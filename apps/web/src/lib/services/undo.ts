import 'server-only';

/**
 * Remove with Undo, for favorites and dislikes.
 *
 * The removed rows wait in Redis for two minutes under the user's id and a
 * random token. A client only ever holds the token, so it cannot choose what a
 * restore writes, or restore anybody else's rows. Without Redis the removal
 * still happens and there is simply no token.
 */
import { randomBytes } from 'node:crypto';

import {
  DISLIKES_MAX_PER_USER,
  isLockTimeoutError,
  limitLockWait,
  Prisma,
  TRANSACTION_LIMITS,
  type MusicSource,
} from '@discord-music/database';
import {
  ConflictError,
  LIMITS,
  NotFoundError,
  redisKey,
  REDIS_NAMESPACE,
  UpstreamError,
  ValidationError,
} from '@discord-music/shared';

import { getDb } from '@/lib/db';
import { getLogger } from '@/lib/logger';
import { getReadyRedis } from '@/lib/redis';
import { isStorable } from '@/lib/services/song-page';
import { clearUserCache } from '@/lib/services/user-cache';

export const UNDO_TTL_SECONDS = 120;
/** How long a request waits for Redis before going without it. */
export const REDIS_WAIT_MS = 300;

const TOKEN = /^[\w-]{32}$/u;

/** `run` on a connected Redis; `undefined` without one; rejects when too slow. */
export async function redisWithin<T>(
  run: (redis: NonNullable<Awaited<ReturnType<typeof getReadyRedis>>>) => Promise<T>,
): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const gaveUp = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Redis did not answer in time.'));
    }, REDIS_WAIT_MS);
  });
  const attempt = async () => {
    const redis = await getReadyRedis();
    return redis === undefined ? undefined : await run(redis);
  };

  try {
    return await Promise.race([attempt(), gaveUp]);
  } finally {
    clearTimeout(timer);
  }
}

function warn(error: unknown): void {
  try {
    getLogger('undo').warn({ err: error }, 'Undo unavailable');
  } catch {
    // Logging must not be the thing that breaks the request.
  }
}

/** What each kind of stash holds. */
interface Stashes {
  favorite: FavoriteRow;
  dislikes: DislikeRow;
}
/** `playlist-track` belongs to playlist-undo.ts. */
type Kind = keyof Stashes | 'playlist-track';

const stashKey = (kind: Kind, userId: string, token: string) =>
  redisKey(REDIS_NAMESPACE.CACHE, 'undo', kind, userId, token);

/** Keep `rows` for a restore. `null` when they could not be kept. */
export async function stash(
  kind: Kind,
  userId: string,
  rows: readonly object[],
): Promise<string | null> {
  const token = randomBytes(24).toString('base64url');
  try {
    const stored = await redisWithin((redis) =>
      redis.set(stashKey(kind, userId, token), JSON.stringify(rows), 'EX', UNDO_TTL_SECONDS),
    );
    return stored === undefined ? null : token;
  } catch (error) {
    warn(error);
    return null;
  }
}

const gone = () => new NotFoundError('This can no longer be undone.');

/** Hand what `stash` kept to `insert`, as JSON gives it back, then forget it. */
export async function restoreStashed<TResult>(
  kind: Kind,
  userId: string,
  token: string,
  insert: (rows: unknown[]) => Promise<TResult>,
): Promise<TResult> {
  if (!TOKEN.test(token)) throw gone();
  const key = stashKey(kind, userId, token);
  const kept = await redisWithin((redis) => redis.get(key)).catch((error: unknown) => {
    warn(error);
    // Nothing was touched and the token is still good.
    throw new UpstreamError('Undo did not go through. Please try again.', { cause: error });
  });
  if (kept === undefined || kept === null) throw gone();

  let result: TResult;
  try {
    result = await insert(JSON.parse(kept) as unknown[]);
  } finally {
    clearUserCache(userId);
  }
  // Best effort: a second restore only skips rows that are already back.
  await redisWithin((redis) => redis.del(key)).catch(warn);
  return result;
}

/** Put the stashed rows back through `insert`, as this user's. */
function restore<TKind extends keyof Stashes, TResult>(
  kind: TKind,
  userId: string,
  token: string,
  insert: (rows: Stashes[TKind][]) => Promise<TResult>,
): Promise<TResult> {
  return restoreStashed(kind, userId, token, (stored) =>
    // JSON has no dates, so `createdAt` comes back as text.
    insert(
      (stored as Stashes[TKind][]).map((row) => ({
        ...row,
        userId,
        createdAt: new Date(row.createdAt),
      })),
    ),
  );
}

interface FavoriteRow {
  readonly id: string;
  readonly userId: string;
  readonly identifier: string;
  readonly title: string;
  readonly author: string;
  readonly durationMs: number;
  readonly uri: string | null;
  readonly source: MusicSource;
  readonly artworkUrl: string | null;
  readonly createdAt: Date;
}

/** Remove one favorite and offer it back for a while. */
export async function takeOutFavorite(
  userId: string,
  favoriteId: string,
): Promise<{ readonly undoToken: string | null }> {
  if (!isStorable(favoriteId)) throw new NotFoundError('Favorite not found.');
  let rows: readonly FavoriteRow[];
  try {
    rows = await getDb().$queryRaw<readonly FavoriteRow[]>(Prisma.sql`
      DELETE FROM favorite_tracks WHERE id = ${favoriteId} AND "userId" = ${userId}
      RETURNING id, "userId", identifier, title, author, "durationMs", uri,
                source::text AS source, "artworkUrl", "createdAt"
    `);
  } finally {
    clearUserCache(userId);
  }
  if (rows.length === 0) throw new NotFoundError('Favorite not found.');
  return { undoToken: await stash('favorite', userId, rows) };
}

/**
 * `run` while holding the user's row, so that restores arriving together cannot
 * each count the same free room. It also holds back other inserts for them,
 * whose foreign key needs the row. The wait for it is bounded.
 */
async function withUserLocked<T>(
  userId: string,
  run: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  try {
    return await getDb().$transaction(async (tx) => {
      await limitLockWait(tx);
      await tx.$queryRaw(Prisma.sql`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`);
      return run(tx);
    }, TRANSACTION_LIMITS);
  } catch (error) {
    if (!isLockTimeoutError(error)) throw error;
    // Nothing was written and the token is kept. "Try again" also gives the message its button.
    throw new ConflictError(
      'Another change of yours is still being saved. Try again in a moment.',
      { cause: error },
    );
  }
}

/** The cap the bot's `/favorite add` enforces. */
const FAVORITES_MAX_PER_USER = LIMITS.PLAYLIST_MAX_TRACKS;

export async function restoreFavorite(userId: string, undoToken: string): Promise<void> {
  await restore('favorite', userId, undoToken, (rows) =>
    withUserLocked(userId, async (tx) => {
      const held = await tx.favoriteTrack.count({ where: { userId } });
      const back = await tx.favoriteTrack.count({
        where: { userId, identifier: { in: rows.map((row) => row.identifier) } },
      });
      if (held + rows.length - back > FAVORITES_MAX_PER_USER) {
        throw new ValidationError(
          `You can save up to ${String(FAVORITES_MAX_PER_USER)} favorites.`,
        );
      }
      // Skips a song that has been favorited again since.
      await tx.favoriteTrack.createMany({ data: rows, skipDuplicates: true });
    }),
  );
}

interface DislikeRow {
  readonly id: string;
  readonly userId: string;
  readonly trackKey: string;
  readonly isrc: string | null;
  readonly title: string;
  readonly author: string;
  readonly source: string;
  readonly createdAt: Date;
}

/** Un-reject several songs and offer them back for a while. */
export async function takeOutDislikes(
  userId: string,
  trackKeys: readonly string[],
): Promise<{ readonly removed: number; readonly undoToken: string | null }> {
  if (trackKeys.length === 0) return { removed: 0, undoToken: null };
  if (!trackKeys.every(isStorable)) throw new ValidationError('Invalid song.');
  let rows: readonly DislikeRow[];
  try {
    rows = await getDb().$queryRaw<readonly DislikeRow[]>(Prisma.sql`
      DELETE FROM disliked_tracks
      WHERE "userId" = ${userId} AND "trackKey" IN (${Prisma.join([...trackKeys])})
      RETURNING id, "userId", "trackKey", isrc, title, author, source, "createdAt"
    `);
  } finally {
    clearUserCache(userId);
  }
  return {
    removed: rows.length,
    undoToken: rows.length === 0 ? null : await stash('dislikes', userId, rows),
  };
}

export async function restoreDislikes(
  userId: string,
  undoToken: string,
): Promise<{ readonly restored: number }> {
  return restore('dislikes', userId, undoToken, (rows) =>
    withUserLocked(userId, async (tx) => {
      const held = await tx.dislikedTrack.count({ where: { userId } });
      const back = await tx.dislikedTrack.count({
        where: { userId, trackKey: { in: rows.map((row) => row.trackKey) } },
      });
      if (held + rows.length - back > DISLIKES_MAX_PER_USER) {
        throw new ValidationError(`You can dislike up to ${String(DISLIKES_MAX_PER_USER)} tracks.`);
      }
      const { count } = await tx.dislikedTrack.createMany({ data: rows, skipDuplicates: true });
      return { restored: count };
    }),
  );
}
