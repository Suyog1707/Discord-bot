import 'server-only';

/**
 * Remove a song from a playlist with Undo, on the Redis stash of undo.ts.
 *
 * The song is kept with its neighbours, so it goes back between them even when
 * the playlist has changed meanwhile.
 */
import { editPlaylistTracks, type PlaylistTrack, type Prisma } from '@discord-music/database';
import { identityOf, LIMITS, NotFoundError } from '@discord-music/shared';

import { getDb } from '@/lib/db';
import { dropTrack, playlistFull } from '@/lib/services/playlists';
import { restoreStashed, stash } from '@/lib/services/undo';
import { clearUserCache } from '@/lib/services/user-cache';

/** Moves rows clear of the live range, so no step breaks (playlistId, position). */
const SHIFT_OFFSET = 1_000_000;

interface Removed {
  readonly row: PlaylistTrack;
  readonly previousId: string | null;
  readonly nextId: string | null;
  /** Rows of this song made after this were not there before. */
  readonly removedAt: Date;
}

/** As the stash gives it back: JSON has no dates. */
type Stored = Omit<Removed, 'row' | 'removedAt'> & {
  readonly row: Omit<PlaylistTrack, 'createdAt'> & { readonly createdAt: string };
  readonly removedAt: string;
};

/** Restored before, or added again since: by a sync, perhaps from Spotify. */
async function isBack(tx: Prisma.TransactionClient, { row, removedAt }: Stored): Promise<boolean> {
  if ((await tx.playlistTrack.count({ where: { id: row.id } })) > 0) return true;
  const added = await tx.playlistTrack.findMany({
    where: { playlistId: row.playlistId, createdAt: { gt: new Date(removedAt) } },
    select: { identifier: true, title: true, author: true },
  });
  const { key } = identityOf(row.author, row.title);
  const plain = (title: string) => title.trim().toLowerCase();
  return added.some(
    (other) =>
      other.identifier === row.identifier ||
      // The key folds different remixes together, so the titles must agree too.
      (identityOf(other.author, other.title).key === key &&
        plain(other.title) === plain(row.title)),
  );
}

export async function takeOutPlaylistTrack(
  userId: string,
  playlistId: string,
  trackId: string,
): Promise<{ readonly undoToken: string | null }> {
  let removed: Removed;
  try {
    removed = await editPlaylistTracks(getDb(), { playlistId, ownerId: userId }, async (tx) => {
      const row = await tx.playlistTrack.findFirst({ where: { id: trackId, playlistId } });
      if (row === null) throw new NotFoundError('Track not found in that playlist.');

      const neighbour = (position: number) =>
        tx.playlistTrack.findFirst({ where: { playlistId, position }, select: { id: true } });
      const previous = await neighbour(row.position - 1);
      const next = await neighbour(row.position + 1);
      await dropTrack(tx, playlistId, row);
      // Read with the playlist locked, so every later add is after it.
      const removedAt = new Date();
      return { row, previousId: previous?.id ?? null, nextId: next?.id ?? null, removedAt };
    });
  } finally {
    clearUserCache(userId);
  }
  return { undoToken: await stash('playlist-track', userId, [removed]) };
}

/** Move the songs from `position` on down one place. */
async function openPlaylistGap(
  tx: Prisma.TransactionClient,
  playlistId: string,
  position: number,
): Promise<void> {
  await tx.playlistTrack.updateMany({
    where: { playlistId, position: { gte: position } },
    data: { position: { increment: SHIFT_OFFSET } },
  });
  await tx.playlistTrack.updateMany({
    where: { playlistId, position: { gte: position + SHIFT_OFFSET } },
    data: { position: { decrement: SHIFT_OFFSET - 1 } },
  });
}

/** Where the song goes now: after its old neighbour, before the other, or near. */
async function placeFor(
  tx: Prisma.TransactionClient,
  { row, previousId, nextId }: Stored,
  trackCount: number,
): Promise<number> {
  const positionOf = async (id: string | null): Promise<number | undefined> => {
    if (id === null) return undefined;
    const found = await tx.playlistTrack.findFirst({
      where: { id, playlistId: row.playlistId },
      select: { position: true },
    });
    return found?.position;
  };
  const previous = await positionOf(previousId);
  if (previous !== undefined) return previous + 1;
  return (await positionOf(nextId)) ?? Math.min(row.position, trackCount);
}

export async function restorePlaylistTrack(userId: string, undoToken: string): Promise<void> {
  await restoreStashed('playlist-track', userId, undoToken, async (stored) => {
    for (const removed of stored as Stored[]) {
      const { row } = removed;
      const { playlistId } = row;
      await editPlaylistTracks(getDb(), { playlistId, ownerId: userId }, async (tx, playlist) => {
        if (await isBack(tx, removed)) return;
        if (playlist.trackCount >= LIMITS.PLAYLIST_MAX_TRACKS) throw playlistFull();

        const position = await placeFor(tx, removed, playlist.trackCount);
        await openPlaylistGap(tx, playlistId, position);
        await tx.playlistTrack.create({
          data: { ...row, position, createdAt: new Date(row.createdAt) },
        });
        await tx.playlist.update({
          where: { id: playlistId },
          data: { trackCount: { increment: 1 } },
        });
      });
    }
  });
}
