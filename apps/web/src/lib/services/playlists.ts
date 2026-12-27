import 'server-only';

/**
 * Playlist CRUD (docs/FEATURES.md).
 *
 * Ownership rule: every mutation checks `ownerId === userId` inside the query
 * itself (`where: { id, ownerId }`), so a forged id can never touch another
 * user's playlist. Track counts are denormalised and updated in the same
 * transaction as the track mutation.
 */
import type { Prisma } from '@prisma/client';
import {
  ConflictError,
  LIMITS,
  NotFoundError,
  nonEmptyString,
  parseOrThrow,
  playlistExportSchema,
  z,
  type PlaylistExport,
} from '@discord-music/shared';
import {
  closePlaylistGap,
  editPlaylistTracks,
  isUniqueConstraintError,
  MusicSource,
  type Playlist,
} from '@discord-music/database';

import { getDb } from '@/lib/db';
import { omitUndefined } from '@/lib/object';
import { withSync } from '@/lib/services/spotify';
import { cachedForUser, clearUserCache } from '@/lib/services/user-cache';

/* ----------------------------------------------------------------- schemas */

export const createPlaylistSchema = z.object({
  name: nonEmptyString(LIMITS.PLAYLIST_NAME_MAX_LENGTH, 'Playlist name'),
  description: z.string().trim().max(LIMITS.PLAYLIST_DESCRIPTION_MAX_LENGTH).optional(),
  folder: z.string().trim().min(1).max(LIMITS.PLAYLIST_NAME_MAX_LENGTH).optional(),
});

export const updatePlaylistSchema = z
  .object({
    name: nonEmptyString(LIMITS.PLAYLIST_NAME_MAX_LENGTH, 'Playlist name').optional(),
    description: z
      .string()
      .trim()
      .max(LIMITS.PLAYLIST_DESCRIPTION_MAX_LENGTH)
      .nullable()
      .optional(),
    visibility: z.enum(['PRIVATE', 'UNLISTED', 'PUBLIC']).optional(),
    folder: z.string().trim().min(1).max(LIMITS.PLAYLIST_NAME_MAX_LENGTH).nullable().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'Provide at least one field to change.');

export const addTrackSchema = z.object({
  encoded: z.string().min(1).max(4096),
  identifier: nonEmptyString(200, 'Identifier'),
  title: nonEmptyString(300, 'Title'),
  author: nonEmptyString(200, 'Author'),
  durationMs: z.number().int().min(0),
  uri: z.url().max(1000).nullable().optional(),
  artworkUrl: z.url().max(1000).nullable().optional(),
  source: z.enum(['youtube', 'spotify', 'soundcloud', 'deezer']),
});

const SOURCE_TO_DB = {
  youtube: MusicSource.YOUTUBE,
  spotify: MusicSource.SPOTIFY,
  soundcloud: MusicSource.SOUNDCLOUD,
  deezer: MusicSource.DEEZER,
} as const;

/* ---------------------------------------------------------------- queries */

export interface PlaylistSyncInfo {
  readonly lastSyncedAt: Date | null;
  readonly allowed: boolean;
  /** Why a re-sync is not allowed. */
  readonly reason: string | null;
}

/** The user's playlists as the database has them, newest change first. Cached. */
export function playlistRows(userId: string) {
  return cachedForUser(userId, JSON.stringify(['playlists']), () =>
    getDb().playlist.findMany({
      where: { ownerId: userId },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        name: true,
        description: true,
        visibility: true,
        folder: true,
        spotifyId: true,
        syncedAt: true,
        trackCount: true,
        playCount: true,
        updatedAt: true,
        // The first covers make the playlist's picture.
        tracks: {
          orderBy: { position: 'asc' },
          take: 4,
          select: { artworkUrl: true, uri: true },
        },
      },
    }),
  );
}

export type PlaylistCard = Awaited<ReturnType<typeof playlistRows>>[number] & {
  /** Null when the playlist is not from Spotify. */
  readonly sync: PlaylistSyncInfo | null;
};

/** How long a list waits to learn which playlists Spotify lets the user re-sync. */
export const SYNC_WAIT_MS = 300;

export async function listPlaylists(userId: string): Promise<readonly PlaylistCard[]> {
  return withSync(userId, await playlistRows(userId), SYNC_WAIT_MS);
}

export async function getPlaylist(
  userId: string,
  playlistId: string,
): Promise<Prisma.PlaylistGetPayload<{ include: { tracks: true } }>> {
  const playlist = await getDb().playlist.findFirst({
    where: { id: playlistId, ownerId: userId },
    include: {
      tracks: {
        orderBy: { position: 'asc' },
      },
    },
  });

  if (playlist === null) {
    throw new NotFoundError('Playlist not found.');
  }

  return playlist;
}

/* -------------------------------------------------------------- mutations */

/** Run a write, then forget what was cached for the user, however it ended. */
async function writing<T>(userId: string, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } finally {
    clearUserCache(userId);
  }
}

const nameTaken = (name: string | undefined) =>
  new ConflictError(`You already have a playlist called “${name ?? ''}”.`);

export const playlistFull = () =>
  new ConflictError(`This playlist is full (${String(LIMITS.PLAYLIST_MAX_TRACKS)} tracks).`);

export async function createPlaylist(userId: string, input: unknown): Promise<Playlist> {
  const data = parseOrThrow(createPlaylistSchema, input);
  const db = getDb();

  const count = await db.playlist.count({ where: { ownerId: userId } });
  if (count >= LIMITS.PLAYLIST_MAX_PER_USER) {
    throw new ConflictError(
      `You have reached the limit of ${String(LIMITS.PLAYLIST_MAX_PER_USER)} playlists.`,
    );
  }

  try {
    return await writing(userId, () =>
      db.playlist.create({
        data: {
          ownerId: userId,
          name: data.name,
          description: data.description ?? null,
          folder: data.folder ?? null,
        },
      }),
    );
  } catch (error) {
    if (isUniqueConstraintError(error)) throw nameTaken(data.name);
    throw error;
  }
}

export async function updatePlaylist(
  userId: string,
  playlistId: string,
  input: unknown,
): Promise<Playlist> {
  const data = omitUndefined(parseOrThrow(updatePlaylistSchema, input));
  const db = getDb();

  let count: number;
  try {
    ({ count } = await writing(userId, () =>
      db.playlist.updateMany({ where: { id: playlistId, ownerId: userId }, data }),
    ));
  } catch (error) {
    if (isUniqueConstraintError(error)) throw nameTaken(data.name);
    throw error;
  }
  if (count === 0) throw new NotFoundError('Playlist not found.');

  const updated = await db.playlist.findUnique({ where: { id: playlistId } });
  // Deleted between the two.
  if (updated === null) throw new NotFoundError('Playlist not found.');
  return updated;
}

export async function deletePlaylist(userId: string, playlistId: string): Promise<void> {
  const { count } = await writing(userId, () =>
    getDb().playlist.deleteMany({ where: { id: playlistId, ownerId: userId } }),
  );
  if (count === 0) throw new NotFoundError('Playlist not found.');
}

export async function addTrackToPlaylist(userId: string, playlistId: string, input: unknown) {
  const track = parseOrThrow(addTrackSchema, input);
  const db = getDb();

  try {
    // The count and position are read with the playlist locked, so neither a
    // second add nor a Spotify sync can change them before the write.
    return await writing(userId, () =>
      editPlaylistTracks(db, { playlistId, ownerId: userId }, async (tx, playlist) => {
        if (playlist.trackCount >= LIMITS.PLAYLIST_MAX_TRACKS) {
          throw playlistFull();
        }

        const maxPosition = await tx.playlistTrack.aggregate({
          where: { playlistId },
          _max: { position: true },
        });

        const created = await tx.playlistTrack.create({
          data: {
            playlistId,
            position: (maxPosition._max.position ?? -1) + 1,
            encoded: track.encoded,
            identifier: track.identifier,
            title: track.title,
            author: track.author,
            durationMs: track.durationMs,
            uri: track.uri ?? null,
            artworkUrl: track.artworkUrl ?? null,
            source: SOURCE_TO_DB[track.source],
          },
        });
        await tx.playlist.update({
          where: { id: playlistId },
          data: { trackCount: { increment: 1 } },
        });
        return created;
      }),
    );
  } catch (error) {
    // Surface a lost race for the position as a retryable conflict instead of
    // an opaque 500.
    if (isUniqueConstraintError(error)) {
      throw new ConflictError('The playlist changed while adding. Try again.');
    }
    throw error;
  }
}

/** Delete one song inside a locked edit, keeping positions and the count right. */
export async function dropTrack(
  tx: Prisma.TransactionClient,
  playlistId: string,
  track: { readonly id: string; readonly position: number },
): Promise<void> {
  await tx.playlistTrack.delete({ where: { id: track.id } });
  await closePlaylistGap(tx, playlistId, track.position);
  await tx.playlist.update({
    where: { id: playlistId },
    data: { trackCount: { decrement: 1 } },
  });
}

export async function removeTrackFromPlaylist(
  userId: string,
  playlistId: string,
  trackId: string,
): Promise<void> {
  await writing(userId, () =>
    editPlaylistTracks(getDb(), { playlistId, ownerId: userId }, async (tx) => {
      const track = await tx.playlistTrack.findFirst({
        where: { id: trackId, playlistId },
        select: { id: true, position: true },
      });
      if (track === null) throw new NotFoundError('Track not found in that playlist.');
      await dropTrack(tx, playlistId, track);
    }),
  );
}

/* ------------------------------------------------- export / import / copy */

// The portable document schema lives in @discord-music/shared so the bot's
// `/playlist export` / `/playlist import` speak the exact same format.
export { playlistExportSchema, type PlaylistExport } from '@discord-music/shared';

const DB_TO_SOURCE = {
  [MusicSource.YOUTUBE]: 'youtube',
  [MusicSource.SPOTIFY]: 'spotify',
  [MusicSource.SOUNDCLOUD]: 'soundcloud',
  [MusicSource.DEEZER]: 'deezer',
} as const;

/** Serialise a playlist to the portable document. */
export async function exportPlaylist(userId: string, playlistId: string): Promise<PlaylistExport> {
  const playlist = await getPlaylist(userId, playlistId);

  return {
    format: 'discord-music-playlist/v1',
    name: playlist.name,
    description: playlist.description,
    folder: playlist.folder,
    tracks: playlist.tracks.map((track) => ({
      encoded: track.encoded,
      identifier: track.identifier,
      title: track.title,
      author: track.author,
      durationMs: track.durationMs,
      uri: track.uri,
      artworkUrl: track.artworkUrl,
      source: DB_TO_SOURCE[track.source],
    })),
  };
}

/** Create a playlist (plus tracks) from a portable document in one transaction. */
export async function importPlaylist(userId: string, input: unknown) {
  const data = parseOrThrow(playlistExportSchema, input);
  const db = getDb();

  const count = await db.playlist.count({ where: { ownerId: userId } });
  if (count >= LIMITS.PLAYLIST_MAX_PER_USER) {
    throw new ConflictError(
      `You have reached the limit of ${String(LIMITS.PLAYLIST_MAX_PER_USER)} playlists.`,
    );
  }

  // A name clash gets a suffix rather than an error: importing someone
  // else's export of "Late night mix" should never require manual renaming.
  const existing = await db.playlist.findUnique({
    where: { ownerId_name: { ownerId: userId, name: data.name } },
    select: { id: true },
  });
  const name = existing === null ? data.name : `${data.name} (imported)`.slice(0, 100);

  try {
    return await writing(userId, () =>
      db.playlist.create({
        data: {
          ownerId: userId,
          name,
          description: data.description,
          folder: data.folder,
          trackCount: data.tracks.length,
          tracks: {
            create: data.tracks.map((track, position) => ({
              position,
              encoded: track.encoded ?? '',
              identifier: track.identifier,
              title: track.title,
              author: track.author,
              durationMs: track.durationMs,
              uri: track.uri ?? null,
              artworkUrl: track.artworkUrl ?? null,
              source: SOURCE_TO_DB[track.source],
            })),
          },
        },
      }),
    );
  } catch (error) {
    if (isUniqueConstraintError(error)) {
      throw new ConflictError('A playlist with that name appeared just now. Try again.');
    }
    throw error;
  }
}

/** Copy one of the user's own playlists, tracks included. */
export async function duplicatePlaylist(userId: string, playlistId: string) {
  const original = await exportPlaylist(userId, playlistId);
  return importPlaylist(userId, { ...original, name: `${original.name} (copy)`.slice(0, 100) });
}
