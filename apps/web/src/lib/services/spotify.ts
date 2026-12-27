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
  isAppError,
  readSpotifySongs,
  spotifyPlaylistCount,
} from '@discord-music/shared';

import { decryptToken, encryptToken } from '@/lib/crypto';
import { getDb } from '@/lib/db';
import { getLogger } from '@/lib/logger';
import type { PlaylistSyncInfo } from '@/lib/services/playlists';
import { cachedForUser, clearUserCache } from '@/lib/services/user-cache';
import {
  exchangeCode,
  getPlaylistMeta,
  getProfile,
  listPlaylists,
  refreshTokens,
  spotifyGet,
  type SpotifyPlaylistSummary,
} from '@/lib/spotify/client';

const EXPIRY_SKEW_MS = 60_000;
/** All the Spotify requests of one import or sync end inside this. */
const SYNC_DEADLINE_MS = 35_000;

/**
 * The Spotify list has a bucket of its own: playlist edits don't change it, and
 * asking Spotify again is slow.
 */
const spotifyBucket = (userId: string) => `spotify:${userId}`;

/** The link changed: forget what was read through it. */
function forgetLink(userId: string): void {
  clearUserCache(userId);
  clearUserCache(spotifyBucket(userId));
}

/* ------------------------------------------------------------------ linking */

export async function completeLink(userId: string, code: string): Promise<void> {
  const tokens = await exchangeCode(code);
  const profile = await getProfile(tokens.accessToken);

  try {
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
  } finally {
    forgetLink(userId);
  }
}

export async function disconnectSpotify(userId: string): Promise<void> {
  let count: number;
  try {
    ({ count } = await getDb().spotifyAccount.deleteMany({ where: { userId } }));
  } finally {
    forgetLink(userId);
  }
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
    forgetLink(userId);
    throw new UpstreamError('Your Spotify link expired. Please connect it again.');
  }

  if (account.expiresAt.getTime() - Date.now() > EXPIRY_SKEW_MS) {
    return accessToken;
  }

  const refreshed = await refreshTokens(refreshToken);
  // Linking another account reuses the row, so write only over the token read.
  const { count } = await db.spotifyAccount.updateMany({
    where: { id: account.id, refreshToken: account.refreshToken },
    data: {
      accessToken: encryptToken(refreshed.accessToken),
      refreshToken: encryptToken(refreshed.refreshToken),
      expiresAt: refreshed.expiresAt,
    },
  });
  if (count === 0) {
    // Another request refreshed the same account first: this token works too.
    const now = await db.spotifyAccount.findUnique({
      where: { userId },
      select: { spotifyId: true },
    });
    if (now?.spotifyId !== account.spotifyId) {
      throw new UpstreamError('Your Spotify link changed just now. Please try again.');
    }
  }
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

export interface SpotifyLink {
  readonly spotifyId: string;
  readonly displayName: string | null;
}

export function findSpotifyLink(userId: string): Promise<SpotifyLink | null> {
  return getDb().spotifyAccount.findUnique({
    where: { userId },
    select: { spotifyId: true, displayName: true },
  });
}

/** The linked account's playlists on Spotify, cached. */
function spotifyPlaylists(userId: string, accountId: string) {
  return cachedForUser(
    spotifyBucket(userId),
    JSON.stringify(['spotify-playlists', accountId]),
    async () => listPlaylists(await getValidAccessToken(userId)),
  );
}

export type SpotifyPlaylists =
  | { readonly status: 'ready'; readonly playlists: readonly SpotifyPlaylistSummary[] }
  | { readonly status: 'slow' }
  | { readonly status: 'failed'; readonly error: unknown };

/**
 * The list, if Spotify answers within `waitMs`. Never rejects; a slow load goes
 * on into the cache.
 */
export async function waitForSpotifyPlaylists(
  userId: string,
  accountId: string,
  waitMs: number,
): Promise<SpotifyPlaylists> {
  let timer: NodeJS.Timeout | undefined;
  const slow = new Promise<SpotifyPlaylists>((resolve) => {
    timer = setTimeout(() => {
      resolve({ status: 'slow' });
    }, waitMs);
  });
  const loaded = spotifyPlaylists(userId, accountId).then(
    (playlists): SpotifyPlaylists => ({ status: 'ready', playlists }),
    (error: unknown): SpotifyPlaylists => ({ status: 'failed', error }),
  );
  try {
    return await Promise.race([loaded, slow]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * True when Spotify's Development Mode will probably refuse this playlist. An
 * unknown owner id is not evidence of a block, so it is allowed.
 */
const isBlocked = (playlist: SpotifyPlaylistSummary, accountId: string): boolean =>
  playlist.collaborative !== true &&
  playlist.owner?.id !== undefined &&
  playlist.owner.id !== accountId;

/** What a saved playlist can do about Spotify; `list` null when nobody asked. */
export function syncInfo(
  row: { readonly spotifyId: string | null; readonly syncedAt: Date | null },
  account: SpotifyLink | null,
  list: SpotifyPlaylists | null,
): PlaylistSyncInfo | null {
  if (row.spotifyId === null) return null;
  const lastSyncedAt = row.syncedAt;
  if (account === null) {
    return { lastSyncedAt, allowed: false, reason: 'Connect Spotify in Settings to re-sync.' };
  }
  const found =
    list?.status === 'ready' ? list.playlists.find((one) => one.id === row.spotifyId) : undefined;
  return found !== undefined && isBlocked(found, account.spotifyId)
    ? {
        lastSyncedAt,
        allowed: false,
        reason: 'Spotify only lets you re-sync playlists you own or collaborate on.',
      }
    : { lastSyncedAt, allowed: true, reason: null };
}

/** `rows` with their `sync`, asking Spotify only when one of them is from there. */
export async function withSync<
  TRow extends { readonly spotifyId: string | null; readonly syncedAt: Date | null },
>(userId: string, rows: readonly TRow[], waitMs: number) {
  const account = rows.some((row) => row.spotifyId !== null) ? await findSpotifyLink(userId) : null;
  const list =
    account === null ? null : await waitForSpotifyPlaylists(userId, account.spotifyId, waitMs);
  return rows.map((row) => ({ ...row, sync: syncInfo(row, account, list) }));
}

/** Liked Songs and every playlist, marked with the saved copy of each. */
export function toImportable(
  playlists: readonly SpotifyPlaylistSummary[],
  saved: readonly { readonly id: string; readonly spotifyId: string | null }[],
  accountId: string,
): readonly ImportableItem[] {
  const bySpotifyId = new Map(saved.map((row) => [row.spotifyId, row.id]));
  return [
    {
      spotifyId: LIKED_SONGS_ID,
      name: 'Liked Songs',
      trackCount: 0,
      owner: null,
      importedPlaylistId: bySpotifyId.get(LIKED_SONGS_ID) ?? null,
      importBlocked: false, // the library endpoint is always allowed
    },
    ...playlists.map((playlist) => ({
      spotifyId: playlist.id,
      name: playlist.name,
      trackCount: spotifyPlaylistCount(playlist),
      owner: playlist.owner?.display_name ?? null,
      importedPlaylistId: bySpotifyId.get(playlist.id) ?? null,
      importBlocked: isBlocked(playlist, accountId),
    })),
  ];
}

export async function listImportable(userId: string): Promise<readonly ImportableItem[]> {
  const account = await findSpotifyLink(userId);
  if (account === null) throw new NotFoundError('Link your Spotify account first.');
  const [playlists, saved] = await Promise.all([
    spotifyPlaylists(userId, account.spotifyId),
    getDb().playlist.findMany({
      where: { ownerId: userId, spotifyId: { not: null } },
      select: { id: true, spotifyId: true },
    }),
  ]);
  return toImportable(playlists, saved, account.spotifyId);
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
  let result: PlaylistSyncResult;
  try {
    result =
      (await syncedPlaylistIfCurrent(db, target)) ??
      (await syncPlaylistFromSpotify(db, {
        ...target,
        name: meta.name,
        list: await readSpotifySongs((url) => spotifyGet(accessToken, url, deadline), spotifyId),
      }));
  } finally {
    clearUserCache(userId);
  }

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
  try {
    return await syncFromSpotify(userId, playlist.spotifyId, playlistId);
  } catch (error) {
    // A sync is one transaction, so this holds. The error keeps its kind.
    if (isAppError(error) && error.message !== 'Playlist not found.') {
      error.message = `${error.message} Your playlist was not changed.`;
    }
    throw error;
  }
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
