/**
 * Bringing a saved playlist in line with its Spotify playlist.
 *
 * The dashboard and the bot both import and re-sync, so the rules live here
 * once. A sync changes only what differs:
 *
 * - every song of the Spotify playlist ends up in the saved one, in Spotify's
 *   order, including songs somebody removed from the saved copy;
 * - a song that came from Spotify and is no longer there is removed, but only
 *   when the whole playlist was read;
 * - a song people added themselves (`fromSpotify` false) always stays, after
 *   the Spotify songs, unless Spotify lists it too.
 *
 * The caller fetches everything from Spotify first. The write is one
 * transaction, so a failure at any point leaves the playlist as it was.
 */
import {
  ConflictError,
  identityOf,
  LIMITS,
  NotFoundError,
  type SkippedSong,
  type SpotifySong,
  type SpotifySongList,
} from '@discord-music/shared';
import { Prisma, type Playlist, type PrismaClient } from '@prisma/client';

import { isLockTimeoutError, isUniqueConstraintError } from './client.js';

export interface SpotifyPlaylistInput {
  /** Internal user id of the owner. */
  readonly ownerId: string;
  readonly spotifyId: string;
  /** The saved copy to re-sync; without it, the owner's oldest one, if any. */
  readonly playlistId?: string;
  /** Used for a first import only. */
  readonly name: string;
  /** Null when Spotify has none, as for Liked Songs. */
  readonly snapshotId: string | null;
  readonly list: SpotifySongList;
}

export interface PlaylistSyncResult {
  readonly playlistId: string;
  readonly name: string;
  readonly status: 'imported' | 'updated' | 'up_to_date';
  readonly added: number;
  readonly removed: number;
  /** Songs in the playlist afterwards. */
  readonly total: number;
  /** Songs left out, whether unusable or over the playlist limit. */
  readonly skipped: readonly SkippedSong[];
  /** Entries of the Spotify playlist that were not read. */
  readonly notRead: number;
}

/** A saved song, as the planning needs it. */
export interface SavedPlaylistRow {
  readonly id: string;
  readonly position: number;
  readonly identifier: string;
  readonly title: string;
  readonly author: string;
  readonly fromSpotify: boolean;
}

export interface SyncPlan {
  /** Every row in its final order: a saved row's id, or a song to insert. */
  readonly order: readonly ({ readonly rowId: string } | { readonly song: SpotifySong })[];
  readonly removeIds: readonly string[];
  /** Songs that did not fit under the playlist limit, in playlist order. */
  readonly notAdded: readonly SpotifySong[];
}

/** Moves rows clear of the live range, so no step breaks (playlistId, position). */
const SHIFT_OFFSET = 1_000_000;
/** A web request has to end inside 55 seconds. */
const TRANSACTION = { maxWait: 3_000, timeout: 15_000 } as const;

/**
 * The transaction timeout does not interrupt a query waiting for a lock, so
 * Postgres has to give up by itself. One row lock can mean two waits in a row,
 * each with its own `lock_timeout`; the statement timeout bounds their sum. A
 * sync takes two locks, and both waits have to fit in the transaction.
 */
const limitLockWait = (tx: Prisma.TransactionClient) =>
  tx.$executeRaw`SELECT set_config('lock_timeout', '5s', true),
    set_config('statement_timeout', '6s', true)`;

const busy = (cause: unknown): ConflictError =>
  new ConflictError('This playlist is being synced. Try again in a moment.', { cause });

const identifierOf = (song: SpotifySong): string => `spotify:track:${song.spotifyId}`;

const plainTitle = (title: string): string => title.trim().toLowerCase();

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [item]);
    else group.push(item);
  }
  return groups;
}

/** The saved row answering for each Spotify entry, if one does. */
function matchRows(
  saved: readonly SavedPlaylistRow[],
  songs: readonly SpotifySong[],
): readonly (SavedPlaylistRow | undefined)[] {
  const own = saved.filter((row) => !row.fromSpotify);
  // Synced rows come first, so an own copy is only taken when they run out.
  const byId = groupBy(
    [...saved.filter((row) => row.fromSpotify), ...own],
    (row) => row.identifier,
  );
  const used = new Set<string>();

  // Spotify may list a song twice, so each saved row answers for one entry.
  const matched = songs.map((song) => {
    const row = byId.get(identifierOf(song))?.shift();
    if (row !== undefined) used.add(row.id);
    return row;
  });

  // By name only after every match by identifier, so it cannot take their rows.
  const ownByName = groupBy(own, (row) => identityOf(row.author, row.title).key);
  songs.forEach((song, index) => {
    if (matched[index] !== undefined) return;
    const identity = identityOf(song.author, song.title);
    // The key folds different remixes together, so those need the same title.
    const strict = identity.variant !== null || identity.titleKey === 'unknown';
    const row = ownByName
      .get(identity.key)
      ?.find(
        (candidate) =>
          !used.has(candidate.id) &&
          (!strict || plainTitle(candidate.title) === plainTitle(song.title)),
      );
    if (row === undefined) return;
    used.add(row.id);
    matched[index] = row;
  });

  // Copies of one song keep their saved order, or each sync would swap them.
  const places = groupBy(
    songs.map((song, index) => ({ song, index })),
    ({ song }) => identifierOf(song),
  );
  for (const group of places.values()) {
    const rows = group
      .flatMap(({ index }) => matched[index] ?? [])
      .sort((a, b) => a.position - b.position);
    group.forEach(({ index }, place) => {
      matched[index] = rows[place];
    });
  }
  return matched;
}

/**
 * Decide what a sync has to change. Pure, so the rules can be tested alone.
 *
 * @param saved - The playlist as it is, in position order.
 * @param complete - False when not all of Spotify's list was seen.
 */
export function planPlaylistSync(
  saved: readonly SavedPlaylistRow[],
  songs: readonly SpotifySong[],
  complete: boolean,
  maxTracks: number = LIMITS.PLAYLIST_MAX_TRACKS,
): SyncPlan {
  const matched = matchRows(saved, songs);
  const placed = new Set(matched.flatMap((row) => row?.id ?? []));
  const unplaced = saved.filter((row) => !placed.has(row.id));
  // A row not seen in a partial read may still be on Spotify.
  const unseen = complete ? [] : unplaced.filter((row) => row.fromSpotify);
  const own = unplaced.filter((row) => !row.fromSpotify);

  // Saved songs are never dropped to make room; only new ones are limited.
  let room = maxTracks - placed.size - unseen.length - own.length;
  const order: ({ rowId: string } | { song: SpotifySong })[] = [];
  const notAdded: SpotifySong[] = [];
  songs.forEach((song, index) => {
    const row = matched[index];
    if (row !== undefined) {
      order.push({ rowId: row.id });
    } else if (room > 0) {
      room -= 1;
      order.push({ song });
    } else {
      notAdded.push(song);
    }
  });
  order.push(...[...unseen, ...own].map((row) => ({ rowId: row.id })));

  return {
    order,
    removeIds: complete ? unplaced.filter((row) => row.fromSpotify).map((row) => row.id) : [],
    notAdded,
  };
}

function rowFor(song: SpotifySong, position: number) {
  return {
    position,
    encoded: '', // the audio is searched for at play time; Spotify's is never streamed
    identifier: identifierOf(song),
    title: song.title,
    author: song.author,
    durationMs: song.durationMs,
    uri: song.uri,
    artworkUrl: song.artworkUrl,
    source: 'SPOTIFY' as const,
    fromSpotify: true,
  };
}

/** The name, or the first free "(Spotify)" form of it, inside the length limit. */
function freeName(wanted: string, taken: ReadonlySet<string>): string {
  const base = wanted.trim() || 'Spotify playlist';
  for (let attempt = 0; ; attempt += 1) {
    const suffix =
      attempt === 0 ? '' : attempt === 1 ? ' (Spotify)' : ` (Spotify ${String(attempt)})`;
    const head = base
      .slice(0, LIMITS.PLAYLIST_NAME_MAX_LENGTH - suffix.length)
      // Half of an emoji is not valid text.
      .replace(/[\uD800-\uDBFF]$/u, '')
      .trimEnd();
    if (!taken.has(head + suffix)) return head + suffix;
  }
}

/** Matches the saved copy of a Spotify playlist: the one named, else the oldest. */
function savedCopy(input: { ownerId: string; spotifyId: string; playlistId?: string }): Prisma.Sql {
  // The id must belong to this Spotify playlist, or a sync would overwrite another.
  const named =
    input.playlistId === undefined ? Prisma.empty : Prisma.sql`AND id = ${input.playlistId}`;
  return Prisma.sql`SELECT id FROM playlists
    WHERE "ownerId" = ${input.ownerId} AND "spotifyId" = ${input.spotifyId} ${named}
    ORDER BY "createdAt" ASC, id ASC LIMIT 1`;
}

async function importPlaylist(
  tx: Prisma.TransactionClient,
  input: SpotifyPlaylistInput,
): Promise<PlaylistSyncResult> {
  const { ownerId, spotifyId, list } = input;
  const owned = await tx.playlist.findMany({ where: { ownerId }, select: { name: true } });
  if (owned.length >= LIMITS.PLAYLIST_MAX_PER_USER) {
    throw new ConflictError(
      `You have reached the limit of ${String(LIMITS.PLAYLIST_MAX_PER_USER)} playlists.`,
    );
  }
  const plan = planPlaylistSync([], list.songs, list.complete);
  const tracks = plan.order.flatMap((entry, position) =>
    'song' in entry ? [rowFor(entry.song, position)] : [],
  );
  const created = await tx.playlist.create({
    data: {
      ownerId,
      name: freeName(input.name, new Set(owned.map((playlist) => playlist.name))),
      folder: 'Spotify',
      spotifyId,
      spotifySnapshotId: list.complete ? input.snapshotId : null,
      syncedAt: new Date(),
      trackCount: tracks.length,
      tracks: { createMany: { data: tracks } },
    },
    select: { id: true, name: true },
  });
  return {
    playlistId: created.id,
    name: created.name,
    status: 'imported',
    added: tracks.length,
    removed: 0,
    total: tracks.length,
    skipped: skippedOf(list, plan),
    notRead: list.notRead,
  };
}

function skippedOf(list: SpotifySongList, plan: SyncPlan): readonly SkippedSong[] {
  return [
    ...list.skipped,
    ...plan.notAdded.map((song) => ({
      title: song.title,
      artist: song.author,
      reason: 'playlist_full' as const,
    })),
  ];
}

async function resyncPlaylist(
  tx: Prisma.TransactionClient,
  playlistId: string,
  input: SpotifyPlaylistInput,
): Promise<PlaylistSyncResult> {
  const { list } = input;
  const existing = await tx.playlist.findUniqueOrThrow({
    where: { id: playlistId },
    select: { name: true, updatedAt: true },
  });
  const saved = await tx.playlistTrack.findMany({
    where: { playlistId },
    orderBy: { position: 'asc' },
    select: {
      id: true,
      position: true,
      identifier: true,
      title: true,
      author: true,
      fromSpotify: true,
    },
  });

  const plan = planPlaylistSync(saved, list.songs, list.complete);
  const positionOf = new Map(saved.map((row) => [row.id, row.position]));
  const added = plan.order.flatMap((entry, position) =>
    'song' in entry ? [{ ...rowFor(entry.song, position), playlistId }] : [],
  );
  const moved = plan.order.flatMap((entry, position) =>
    'rowId' in entry && positionOf.get(entry.rowId) !== position
      ? [{ id: entry.rowId, position }]
      : [],
  );

  if (plan.removeIds.length > 0) {
    await tx.playlistTrack.deleteMany({ where: { id: { in: [...plan.removeIds] } } });
  }
  if (moved.length > 0) {
    const ids = moved.map((row) => row.id);
    await tx.playlistTrack.updateMany({
      where: { id: { in: ids } },
      data: { position: { increment: SHIFT_OFFSET } },
    });
    await tx.$executeRaw(Prisma.sql`
      UPDATE playlist_tracks AS track SET position = target.position
      FROM unnest(${ids}::text[], ${moved.map((row) => row.position)}::int[])
        AS target(id, position)
      WHERE track.id = target.id
    `);
  }
  if (added.length > 0) await tx.playlistTrack.createMany({ data: added });

  const unchanged = plan.removeIds.length === 0 && moved.length === 0 && added.length === 0;
  await tx.playlist.update({
    where: { id: playlistId },
    data: {
      // Without a snapshot the next sync reads the playlist again.
      spotifySnapshotId: list.complete ? input.snapshotId : null,
      syncedAt: new Date(),
      trackCount: plan.order.length,
      // A sync that changed nothing must not move it up "recently updated".
      ...(unchanged ? { updatedAt: existing.updatedAt } : {}),
    },
  });

  return {
    playlistId,
    name: existing.name,
    status: unchanged ? 'up_to_date' : 'updated',
    added: added.length,
    removed: plan.removeIds.length,
    total: plan.order.length,
    skipped: skippedOf(list, plan),
    notRead: list.notRead,
  };
}

/** Import a Spotify playlist, or re-sync the copy the owner already has. */
export async function syncPlaylistFromSpotify(
  db: PrismaClient,
  input: SpotifyPlaylistInput,
): Promise<PlaylistSyncResult> {
  try {
    return await db.$transaction(async (tx) => {
      await limitLockWait(tx);
      // Two syncs of one playlist run one after the other: the second then finds
      // nothing left to do. Taken before reading, so it also covers first
      // imports. Always this lock before the row lock.
      const lockKey = `playlist-sync:${input.ownerId}:${input.spotifyId}`;
      await tx.$executeRaw(
        Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`,
      );
      // The row lock holds off a song added or removed by hand until this is written.
      const [existing] = await tx.$queryRaw<{ id: string }[]>(
        Prisma.sql`${savedCopy(input)} FOR UPDATE`,
      );
      if (existing !== undefined) return resyncPlaylist(tx, existing.id, input);
      if (input.playlistId !== undefined) throw new NotFoundError('Playlist not found.');
      return importPlaylist(tx, input);
    }, TRANSACTION);
  } catch (error) {
    if (isLockTimeoutError(error)) throw busy(error);
    if (isUniqueConstraintError(error)) {
      throw new ConflictError('The playlist changed while it was being synced. Try again.', {
        cause: error,
      });
    }
    throw error;
  }
}

/**
 * Skip the reading when Spotify's snapshot is the one already saved.
 *
 * @returns The `up_to_date` result, or null when a sync is needed.
 */
export async function syncedPlaylistIfCurrent(
  db: PrismaClient,
  input: {
    readonly ownerId: string;
    readonly spotifyId: string;
    readonly playlistId?: string;
    readonly snapshotId: string | null;
  },
): Promise<PlaylistSyncResult | null> {
  if (input.snapshotId === null) return null;
  // Raw, so that looking does not count as updating the playlist.
  const update = Prisma.sql`UPDATE playlists SET "syncedAt" = ${new Date()}
    WHERE id = (${savedCopy(input)}) AND "spotifySnapshotId" = ${input.snapshotId}
    RETURNING id, name, "trackCount"`;
  let row: { id: string; name: string; trackCount: number } | undefined;
  try {
    [row] = await db.$transaction(async (tx) => {
      await limitLockWait(tx);
      return tx.$queryRaw<{ id: string; name: string; trackCount: number }[]>(update);
    }, TRANSACTION);
  } catch (error) {
    if (isLockTimeoutError(error)) throw busy(error);
    throw error;
  }
  if (row === undefined) return null;
  return {
    playlistId: row.id,
    name: row.name,
    status: 'up_to_date',
    added: 0,
    removed: 0,
    total: row.trackCount,
    skipped: [],
    notRead: 0,
  };
}

/**
 * Change a playlist's songs by hand, with the row locked against a sync.
 *
 * The saved snapshot is cleared, so the next sync compares the songs again.
 */
export async function editPlaylistTracks<T>(
  db: PrismaClient,
  where: { readonly playlistId: string; readonly ownerId: string },
  edit: (tx: Prisma.TransactionClient, playlist: Playlist) => Promise<T>,
): Promise<T> {
  const { playlistId, ownerId } = where;
  try {
    return await db.$transaction(async (tx) => {
      await limitLockWait(tx);
      await tx.$queryRaw(
        Prisma.sql`SELECT id FROM playlists WHERE id = ${playlistId} AND "ownerId" = ${ownerId} FOR UPDATE`,
      );
      const playlist = await tx.playlist.findFirst({ where: { id: playlistId, ownerId } });
      if (playlist === null) throw new NotFoundError('Playlist not found.');
      const result = await edit(tx, playlist);
      await tx.playlist.update({ where: { id: playlistId }, data: { spotifySnapshotId: null } });
      return result;
    }, TRANSACTION);
  } catch (error) {
    if (isLockTimeoutError(error)) throw busy(error);
    throw error;
  }
}

/** Move every song after `position` up one place, once that one is deleted. */
export async function closePlaylistGap(
  tx: Prisma.TransactionClient,
  playlistId: string,
  position: number,
): Promise<void> {
  // In two steps, so no row lands on a position still in use.
  await tx.playlistTrack.updateMany({
    where: { playlistId, position: { gt: position } },
    data: { position: { increment: SHIFT_OFFSET } },
  });
  await tx.playlistTrack.updateMany({
    where: { playlistId, position: { gt: position + SHIFT_OFFSET } },
    data: { position: { decrement: SHIFT_OFFSET + 1 } },
  });
}
