import 'server-only';

/**
 * Spotify account linking, token lifecycle and playlist import/sync.
 *
 * Tokens are encrypted before storage and decrypted only transiently for API
 * calls. Refresh happens automatically 60s before expiry; a refresh that
 * fails with a decryption error (rotated NEXTAUTH_SECRET) surfaces as
 * "relink required" instead of a 500.
 */
import {
  syncPlaylistFromSpotify,
  syncedPlaylistIfCurrent,
  type PlaylistSyncResult,
} from '@discord-music/database';
import {
  ConflictError,
  LIKED_SONGS_ID,
  NotFoundError,
  UpstreamError,
  readSpotifySongs,
  spotifyPlaylistCount,
} from '@discord-music/shared';

import { decryptToken, encryptToken } from '@/lib/crypto';
import { getDb } from '@/lib/db';
import { getLogger } from '@/lib/logger';
import {
  exchangeCode,
  getPlaylistMeta,
  getProfile,
  listPlaylists,
  refreshTokens,
  spotifyGet,
} from '@/lib/spotify/client';

const EXPIRY_SKEW_MS = 60_000;
/** All the Spotify requests of one import or sync end inside this. */
const SYNC_DEADLINE_MS = 35_000;

/* ------------------------------------------------------------------ linking */

export async function completeLink(userId: string, code: string): Promise<void> {
  const tokens = await exchangeCode(code);
  const profile = await getProfile(tokens.accessToken);

  await getDb().spotifyAccount.upsert({
    where: { userId },
    update: {
      spotifyId: profile.id,
      displayName: profile.display_name,
      country: profile.country ?? null,
      accessToken: encryptToken(tokens.accessToken),
      refreshToken: encryptToken(tokens.refreshToken),
      expiresAt: tokens.expiresAt,
      scopes: tokens.scopes,
    },
    create: {
      userId,
      spotifyId: profile.id,
      displayName: profile.display_name,
      country: profile.country ?? null,
      accessToken: encryptToken(tokens.accessToken),
      refreshToken: encryptToken(tokens.refreshToken),
      expiresAt: tokens.expiresAt,
      scopes: tokens.scopes,
    },
  });
}

export async function disconnectSpotify(userId: string): Promise<void> {
  const { count } = await getDb().spotifyAccount.deleteMany({ where: { userId } });
  if (count === 0) throw new NotFoundError('No Spotify account is linked.');
}

export interface SpotifyStatus {
  readonly linked: boolean;
  readonly displayName: string | null;
  readonly spotifyId: string | null;
  readonly country: string | null;
  readonly scopes: readonly string[];
  readonly linkedAt: Date | null;
  /** Whether this library may steer autoplay in a shared voice channel. */
  readonly autoplayOptIn: boolean;
}

export async function getSpotifyStatus(userId: string): Promise<SpotifyStatus> {
  const account = await getDb().spotifyAccount.findUnique({
    where: { userId },
    select: {
      displayName: true,
      spotifyId: true,
      country: true,
      scopes: true,
      createdAt: true,
      autoplayOptIn: true,
    },
  });
  if (account === null) {
    return {
      linked: false,
      displayName: null,
      spotifyId: null,
      country: null,
      scopes: [],
      linkedAt: null,
      autoplayOptIn: false,
    };
  }
  return {
    linked: true,
    displayName: account.displayName,
    spotifyId: account.spotifyId,
    country: account.country,
    scopes: account.scopes.split(' '),
    autoplayOptIn: account.autoplayOptIn,
    linkedAt: account.createdAt,
  };
}

/** Decrypt, refresh when near expiry, persist rotations, return plaintext. */
export async function getValidAccessToken(userId: string): Promise<string> {
  const db = getDb();
  const account = await db.spotifyAccount.findUnique({ where: { userId } });
  if (account === null) {
    throw new NotFoundError('Link your Spotify account first.');
  }

  const accessToken = decryptToken(account.accessToken);
  const refreshToken = decryptToken(account.refreshToken);
  if (accessToken === null || refreshToken === null) {
    // Encryption key rotated since linking — stored tokens are unreadable.
    await db.spotifyAccount.delete({ where: { id: account.id } }).catch(() => undefined);
    throw new UpstreamError('Your Spotify link expired. Please connect it again.');
  }

  if (account.expiresAt.getTime() - Date.now() > EXPIRY_SKEW_MS) {
    return accessToken;
  }

  const refreshed = await refreshTokens(refreshToken);
  await db.spotifyAccount.update({
    where: { id: account.id },
    data: {
      accessToken: encryptToken(refreshed.accessToken),
      refreshToken: encryptToken(refreshed.refreshToken),
      expiresAt: refreshed.expiresAt,
    },
  });
  return refreshed.accessToken;
}

/* ---------------------------------------------------------------- importing */

export interface ImportableItem {
  readonly spotifyId: string;
  readonly name: string;
  readonly trackCount: number;
  readonly owner: string | null;
  /** Set when a local playlist already mirrors this Spotify item. */
  readonly importedPlaylistId: string | null;
  /**
   * True when Spotify's Development Mode will probably refuse this playlist:
   * it is neither owned nor collaborative for the linked account. Advisory
   * only — the import is still attempted, because an extended-quota app may
   * be allowed to read it.
   */
  readonly importBlocked: boolean;
}

export async function listImportable(userId: string): Promise<readonly ImportableItem[]> {
  const accessToken = await getValidAccessToken(userId);
  const [playlists, existing, status] = await Promise.all([
    listPlaylists(accessToken),
    getDb().playlist.findMany({
      where: { ownerId: userId, spotifyId: { not: null } },
      select: { id: true, spotifyId: true },
    }),
    getSpotifyStatus(userId),
  ]);
  const bytSpotifyId = new Map(existing.map((row) => [row.spotifyId, row.id]));

  const items: ImportableItem[] = [
    {
      spotifyId: LIKED_SONGS_ID,
      name: 'Liked Songs',
      trackCount: 0,
      owner: null,
      importedPlaylistId: bytSpotifyId.get(LIKED_SONGS_ID) ?? null,
      importBlocked: false, // the library endpoint is always allowed
    },
    ...playlists.map((playlist) => ({
      spotifyId: playlist.id,
      name: playlist.name,
      trackCount: spotifyPlaylistCount(playlist),
      owner: playlist.owner?.display_name ?? null,
      importedPlaylistId: bytSpotifyId.get(playlist.id) ?? null,
      // Unknown owner id (either side) is not evidence of a block, so allow it.
      importBlocked:
        playlist.collaborative !== true &&
        playlist.owner?.id !== undefined &&
        status.spotifyId !== null &&
        playlist.owner.id !== status.spotifyId,
    })),
  ];
  return items;
}

/** `trackCount` and `changed` repeat `total` and `status` for the pages. */
export type SpotifySyncResult = PlaylistSyncResult & {
  readonly trackCount: number;
  readonly changed: boolean;
};

/** @param playlistId - The saved copy to re-sync; without it, import. */
async function syncFromSpotify(
  userId: string,
  spotifyId: string,
  playlistId?: string,
): Promise<SpotifySyncResult> {
  const deadline = Date.now() + SYNC_DEADLINE_MS;
  const db = getDb();
  const accessToken = await getValidAccessToken(userId);

  // The snapshot is read before the songs: a change made while they are being
  // read then differs from the saved snapshot, so the next sync sees it.
  // Spotify exposes no snapshot for Liked Songs, which is read every time.
  const meta =
    spotifyId === LIKED_SONGS_ID
      ? { name: 'Liked Songs', snapshot_id: null }
      : await getPlaylistMeta(accessToken, spotifyId, deadline);

  const target = {
    ownerId: userId,
    spotifyId,
    ...(playlistId === undefined ? {} : { playlistId }),
    snapshotId: meta.snapshot_id ?? null,
  };
  const result =
    (await syncedPlaylistIfCurrent(db, target)) ??
    (await syncPlaylistFromSpotify(db, {
      ...target,
      name: meta.name,
      list: await readSpotifySongs((url) => spotifyGet(accessToken, url, deadline), spotifyId),
    }));

  getLogger('spotify-import').child({ userId, spotifyId }).info(
    {
      playlistId: result.playlistId,
      status: result.status,
      added: result.added,
      removed: result.removed,
      total: result.total,
      skipped: result.skipped.length,
      notRead: result.notRead,
    },
    'Spotify sync complete',
  );
  return { ...result, trackCount: result.total, changed: result.status !== 'up_to_date' };
}

/**
 * Import a Spotify playlist (or Liked Songs) as a local playlist, or
 * re-synchronise the copy the user already has.
 */
export function importSpotifyItem(userId: string, spotifyId: string): Promise<SpotifySyncResult> {
  return syncFromSpotify(userId, spotifyId);
}

/** Re-sync one previously imported playlist by its local id. */
export async function syncSpotifyPlaylist(
  userId: string,
  playlistId: string,
): Promise<SpotifySyncResult> {
  const playlist = await getDb().playlist.findFirst({
    where: { id: playlistId, ownerId: userId },
    select: { spotifyId: true },
  });
  if (playlist === null) throw new NotFoundError('Playlist not found.');
  if (playlist.spotifyId === null) {
    throw new ConflictError('This playlist was not imported from Spotify.');
  }
  return syncFromSpotify(userId, playlist.spotifyId, playlistId);
}

/**
 * Turn autoplay personalisation on or off for this account.
 *
 * Separate from linking on purpose. Connecting Spotify is about playback the
 * user asks for one action at a time; letting the same library quietly steer
 * what a whole voice channel hears is a different thing to agree to, and has
 * to be refusable without unlinking.
 */
export async function setSpotifyAutoplayOptIn(userId: string, optIn: boolean): Promise<void> {
  await getDb().spotifyAccount.updateMany({ where: { userId }, data: { autoplayOptIn: optIn } });
}
