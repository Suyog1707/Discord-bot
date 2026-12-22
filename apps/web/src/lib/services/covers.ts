import 'server-only';

/**
 * Covers for played songs.
 *
 * Play history stores no artwork, but the same link usually sits in a queue or
 * a playlist that does. Looking it up there avoids a migration, and YouTube
 * links fill in the rest by themselves (see `artworkFor`).
 */
import { artworkFor } from '@/lib/artwork';
import { getDb } from '@/lib/db';

export async function coversByUri(
  uris: readonly (string | null)[],
): Promise<(uri: string | null) => string | null> {
  const missing = [...new Set(uris)].filter(
    (uri): uri is string => uri !== null && artworkFor({ uri }) === null,
  );
  const known = new Map<string, string | null>();

  if (missing.length > 0) {
    const query = {
      where: { uri: { in: missing }, artworkUrl: { not: null } },
      distinct: ['uri' as const],
      select: { uri: true, artworkUrl: true },
    };
    const db = getDb();
    const found = await Promise.all([
      db.queueTrack.findMany(query),
      db.playlistTrack.findMany(query),
    ]);
    for (const row of found.flat()) if (row.uri !== null) known.set(row.uri, row.artworkUrl);
  }

  return (uri) => artworkFor({ uri, artworkUrl: uri === null ? null : (known.get(uri) ?? null) });
}
