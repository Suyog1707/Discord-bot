import 'server-only';

/**
 * The signed-in user's favorite tracks. Written from the bot (`/favorite add`)
 * and read/removed here — the Discord snowflake anchors both sides to the same
 * User row, so favorites saved in Discord appear on the dashboard immediately.
 */
import { Prisma } from '@discord-music/database';
import { NotFoundError } from '@discord-music/shared';

import { getDb } from '@/lib/db';
import { normaliseSongQuery, songPage, type SongPageQuery } from '@/lib/services/song-page';
import { cachedForUser, clearUserCache } from '@/lib/services/user-cache';

export interface FavoriteView {
  readonly id: string;
  readonly title: string;
  readonly author: string;
  readonly durationMs: number;
  readonly uri: string | null;
  readonly artworkUrl: string | null;
  readonly source: string;
  readonly createdAt: Date;
}

export async function listFavorites(userId: string): Promise<readonly FavoriteView[]> {
  const rows = await getDb().favoriteTrack.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    select: {
      id: true,
      title: true,
      author: true,
      durationMs: true,
      uri: true,
      artworkUrl: true,
      source: true,
      createdAt: true,
    },
  });
  return rows;
}

export interface FavoritePage {
  readonly items: readonly FavoriteView[];
  /** Send back as `?cursor=` for the next page; `null` at the end of the list. */
  readonly nextCursor: string | null;
  /** Favorites matching the search, not only those on this page. */
  readonly total: number;
}

async function loadFavorites(userId: string, query: SongPageQuery): Promise<FavoritePage> {
  const { rows, nextCursor, total } = await songPage<FavoriteView & { at: Date }>(
    Prisma.sql`SELECT id, title, author, "durationMs", uri, "artworkUrl", source::text AS source,
                      "createdAt", "createdAt" AS "at"
               FROM favorite_tracks WHERE "userId" = ${userId}`,
    query,
  );
  return {
    items: rows.map((row) => ({
      id: row.id,
      title: row.title,
      author: row.author,
      durationMs: row.durationMs,
      uri: row.uri,
      artworkUrl: row.artworkUrl,
      source: row.source,
      createdAt: row.createdAt,
    })),
    nextCursor,
    total,
  };
}

/** One page of favorites, newest first unless `sort` says otherwise. */
export function pageFavorites(userId: string, query: SongPageQuery = {}): Promise<FavoritePage> {
  const key = JSON.stringify(['favorites', normaliseSongQuery(query)]);
  return cachedForUser(userId, key, () => loadFavorites(userId, query));
}

/** Remove one favorite, scoped to its owner. */
export async function removeFavorite(userId: string, favoriteId: string): Promise<void> {
  try {
    const { count } = await getDb().favoriteTrack.deleteMany({
      where: { id: favoriteId, userId },
    });
    if (count === 0) throw new NotFoundError('Favorite not found.');
  } finally {
    clearUserCache(userId);
  }
}
