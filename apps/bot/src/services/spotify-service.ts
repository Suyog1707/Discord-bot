/**
 * Linked-Spotify-account access for slash commands.
 *
 * The dashboard performs the OAuth flow and stores AES-256-GCM-encrypted
 * tokens (apps/web/src/lib/crypto.ts). This service is the bot-side reader:
 * it decrypts with the same NEXTAUTH_SECRET-derived key, refreshes near
 * expiry (persisting rotations), and exposes the read calls `/spotify`
 * needs. Everything degrades gracefully: without SPOTIFY_CLIENT_ID/SECRET or
 * NEXTAUTH_SECRET the commands point the user at the dashboard instead.
 *
 * Spotify audio is never streamed — playlist playback goes through metadata →
 * Lavalink search, exactly like Spotify URLs.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';

import {
  syncedPlaylistIfCurrent,
  syncPlaylistFromSpotify,
  type PlaylistSyncResult,
  type PrismaClient,
  type SpotifyAccount,
} from '@discord-music/database';
import {
  fetchSpotify,
  LIKED_SONGS_ID,
  NotFoundError,
  readSpotifySongs,
  UpstreamError,
  spotifyTrack,
  spotifyPlaylistCount,
  spotifyApiUrl,
  spotifyRequestError,
  type SkipReason,
} from '@discord-music/shared';

import { getEnv } from '../config/env.js';
import { getLogger } from '../lib/logger.js';
import { LEFT_OUT, unusableSpotifyEntry, type LeftOutSong } from '../music/left-out.js';
import type { SpotifyTrackMeta } from '../music/spotify-resolver.js';

const logger = getLogger('spotify-account');

const ACCOUNTS_BASE = 'https://accounts.spotify.com';
const TIMEOUT_MS = 10_000;
const EXPIRY_SKEW_MS = 60_000;
/** How long one read may wait out a rate limit; playback cannot sit longer. */
const READ_DEADLINE_MS = 5_000;
/** The whole Spotify part of an import or sync. */
const IMPORT_DEADLINE_MS = 60_000;

const LEFT_OUT_REASON: Record<SkipReason, string> = {
  playlist_full: LEFT_OUT.playlistFull,
  local_file: LEFT_OUT.localFile,
  not_music: LEFT_OUT.notMusic,
  unavailable: LEFT_OUT.removed,
};

/* -------------------------------------------------------- token encryption */
// Mirror of apps/web/src/lib/crypto.ts — same derivation, same v1 format.

const CRYPTO_VERSION = 'v1';
const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12;

function encryptionKey(): Buffer | null {
  const secret = getEnv().NEXTAUTH_SECRET;
  if (secret === undefined) return null;
  return createHash('sha256').update(`${secret}:token-encryption`).digest();
}

function decryptToken(stored: string): string | null {
  const key = encryptionKey();
  const [version, ivPart, dataPart, tagPart] = stored.split('.');
  if (
    key === null ||
    version !== CRYPTO_VERSION ||
    ivPart === undefined ||
    dataPart === undefined ||
    tagPart === undefined
  ) {
    return null;
  }
  try {
    const decipher = createDecipheriv(ALGORITHM, key, Buffer.from(ivPart, 'base64url'));
    decipher.setAuthTag(Buffer.from(tagPart, 'base64url'));
    return Buffer.concat([
      decipher.update(Buffer.from(dataPart, 'base64url')),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}

function encryptToken(plaintext: string): string {
  const key = encryptionKey();
  if (key === null) throw new UpstreamError('Token encryption key is not configured.');
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return [
    CRYPTO_VERSION,
    iv.toString('base64url'),
    ciphertext.toString('base64url'),
    cipher.getAuthTag().toString('base64url'),
  ].join('.');
}

/* --------------------------------------------------------------- API types */

interface RawTrack {
  readonly id: string | null;
  readonly name: string;
  readonly duration_ms: number;
  readonly artists: readonly { readonly name: string }[];
  readonly album?: {
    readonly name?: string;
    readonly images?: readonly { readonly url: string }[];
  };
  readonly external_urls?: { readonly spotify?: string };
  readonly is_local?: boolean;
}

export interface UserPlaylist {
  readonly spotifyId: string;
  readonly name: string;
  /** Null for Liked Songs, whose size Spotify does not list. */
  readonly trackCount: number | null;
  readonly owner: string | null;
  readonly artworkUrl: string | null;
  readonly isPublic: boolean | null;
  readonly snapshotId: string | null;
}

export interface UserTrack extends SpotifyTrackMeta {
  readonly spotifyId: string | null;
  readonly uri: string | null;
}

export interface SpotifyImportResult {
  readonly name: string;
  readonly trackCount: number;
  /** False when the saved copy was already up to date. */
  readonly changed: boolean;
  readonly status: PlaylistSyncResult['status'];
  readonly added: number;
  readonly removed: number;
  readonly leftOut: readonly LeftOutSong[];
  /** Entries of the Spotify playlist that were not read. */
  readonly notRead: number;
}

function toImportResult(result: PlaylistSyncResult): SpotifyImportResult {
  return {
    name: result.name,
    trackCount: result.total,
    changed: result.status !== 'up_to_date',
    status: result.status,
    added: result.added,
    removed: result.removed,
    leftOut: result.skipped.map(({ title, artist, reason }) => ({
      title,
      artist,
      reason: LEFT_OUT_REASON[reason],
    })),
    notRead: result.notRead,
  };
}

function toUserTrack(track: RawTrack): UserTrack {
  const spotifyUrl =
    track.external_urls?.spotify ??
    (track.id === null ? null : `https://open.spotify.com/track/${track.id}`);
  return {
    spotifyId: track.id,
    title: track.name,
    artist: track.artists.map((artist) => artist.name).join(', '),
    durationMs: track.duration_ms,
    artworkUrl: track.album?.images?.[0]?.url ?? null,
    isrc: null,
    album: track.album?.name ?? null,
    spotifyUrl,
    uri: spotifyUrl,
  };
}

export class SpotifyService {
  readonly #prisma: PrismaClient;
  /**
   * Decrypted access tokens, held until shortly before Spotify expires them.
   *
   * Recheck the database link so dashboard unlink/relink takes effect across
   * players, but avoid repeating AES decryption while its stored token matches.
   */
  readonly #tokenCache = new Map<
    string,
    { value: string; expiresAt: number; storedAccessToken: string }
  >();

  constructor(prisma: PrismaClient) {
    this.#prisma = prisma;
  }

  /** Client credentials present — URL playback and refresh both need them. */
  isConfigured(): boolean {
    const env = getEnv();
    return env.SPOTIFY_CLIENT_ID !== undefined && env.SPOTIFY_CLIENT_SECRET !== undefined;
  }

  /** Whether the bot can read tokens the dashboard stored. */
  canReadTokens(): boolean {
    return this.isConfigured() && getEnv().NEXTAUTH_SECRET !== undefined;
  }

  async status(discordId: string): Promise<SpotifyAccount | null> {
    return this.#prisma.spotifyAccount.findFirst({ where: { user: { discordId } } });
  }

  /**
   * Playback-only token lookup. An absent link is normal for `/play` and must
   * not turn a public Spotify URL into an account-linking requirement.
   */
  async accessTokenForPlayback(discordId: string): Promise<string | null> {
    if (!this.canReadTokens()) return null;
    const account = await this.status(discordId);
    // No link is normal for `/play`: the caller falls back to public metadata.
    return account === null ? null : this.#validAccessToken(discordId, account);
  }

  /** Unlink. Returns false when nothing was linked. */
  async disconnect(discordId: string): Promise<boolean> {
    this.#tokenCache.delete(discordId);
    const { count } = await this.#prisma.spotifyAccount.deleteMany({
      where: { user: { discordId } },
    });
    return count > 0;
  }

  /**
   * @param known The already-fetched account row, when the caller has one —
   * re-reading it here would double the database cost of every Spotify command.
   */
  async #validAccessToken(discordId: string, known?: SpotifyAccount): Promise<string> {
    const account = known ?? (await this.status(discordId));
    if (account === null) {
      this.#tokenCache.delete(discordId);
      throw new NotFoundError(
        'No Spotify account linked — connect one with `/spotify connect` first.',
      );
    }

    // The dashboard or another player may unlink/relink the account. A local
    // cache must never override the current database link or its new token.
    const cached = this.#tokenCache.get(discordId);
    if (
      cached?.storedAccessToken === account.accessToken &&
      cached.expiresAt - Date.now() > EXPIRY_SKEW_MS
    )
      return cached.value;

    const accessToken = decryptToken(account.accessToken);
    const refreshToken = decryptToken(account.refreshToken);
    if (accessToken === null || refreshToken === null) {
      throw new UpstreamError(
        'Your Spotify link cannot be read here — reconnect it on the dashboard.',
      );
    }

    if (account.expiresAt.getTime() - Date.now() > EXPIRY_SKEW_MS) {
      this.#tokenCache.set(discordId, {
        value: accessToken,
        expiresAt: account.expiresAt.getTime(),
        storedAccessToken: account.accessToken,
      });
      return accessToken;
    }

    const env = getEnv();
    if (env.SPOTIFY_CLIENT_ID === undefined || env.SPOTIFY_CLIENT_SECRET === undefined) {
      throw new UpstreamError('Spotify is not configured on the bot.');
    }
    let response: Response;
    try {
      response = await fetch(`${ACCOUNTS_BASE}/api/token`, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${Buffer.from(
            `${env.SPOTIFY_CLIENT_ID}:${env.SPOTIFY_CLIENT_SECRET}`,
          ).toString('base64')}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (error) {
      throw new UpstreamError('Spotify did not respond in time. Try again shortly.', {
        cause: error,
      });
    }
    if (response.status === 401 || response.status === 403) {
      throw new UpstreamError(
        'Your Spotify connection expired. Reconnect it on the dashboard and try again.',
      );
    }
    if (response.status === 429) {
      throw new UpstreamError('Spotify is rate limiting requests. Try again shortly.');
    }
    if (!response.ok) throw new UpstreamError('Spotify token refresh failed. Try again shortly.');
    const data = (await response.json()) as {
      access_token: string;
      refresh_token?: string;
      expires_in: number;
    };

    const expiresAt = Date.now() + data.expires_in * 1000;
    const storedAccessToken = encryptToken(data.access_token);
    await this.#prisma.spotifyAccount.update({
      where: { id: account.id },
      data: {
        accessToken: storedAccessToken,
        // Spotify usually keeps the refresh token; rotate when it sends a new one.
        refreshToken: encryptToken(data.refresh_token ?? refreshToken),
        expiresAt: new Date(expiresAt),
      },
    });
    this.#tokenCache.set(discordId, { value: data.access_token, expiresAt, storedAccessToken });
    return data.access_token;
  }

  /**
   * @param deadline - Epoch ms shared by the reads of one import; a read on its
   *   own gets a short one.
   */
  async #apiGet<T>(discordId: string, path: string, deadline?: number): Promise<T> {
    const token = await this.#validAccessToken(discordId);
    if (deadline !== undefined && Date.now() >= deadline) {
      throw new UpstreamError('Spotify took too long to answer. Try again shortly.');
    }
    const url = spotifyApiUrl(path.startsWith('/') ? `/v1${path}` : path);
    let response: Response;
    try {
      response = await fetchSpotify(
        () =>
          fetch(url, {
            headers: { Authorization: `Bearer ${token}` },
            signal: AbortSignal.timeout(TIMEOUT_MS),
          }),
        deadline ?? Date.now() + READ_DEADLINE_MS,
      );
    } catch (error) {
      throw new UpstreamError('Spotify did not respond in time. Try again shortly.', {
        cause: error,
      });
    }
    if (!response.ok)
      throw spotifyRequestError(response.status, response.headers.get('retry-after'));
    try {
      return (await response.json()) as T;
    } catch (error) {
      throw new UpstreamError('Spotify sent an unreadable answer. Try again shortly.', {
        // A parse error quotes the body, which must not reach the logs.
        ...(error instanceof SyntaxError ? {} : { cause: error }),
      });
    }
  }

  /** The user's playlists (Liked Songs first), newest-touched first. */
  async listPlaylists(discordId: string): Promise<UserPlaylist[]> {
    interface Page {
      /**
       * Entries are nullable: Spotify pads a page with nulls for playlists the
       * user can no longer see.
       */
      items: ({
        id: string;
        name: string;
        snapshot_id: string;
        /** Legacy and current Spotify playlist count fields. */
        tracks: { total: number } | null;
        items?: { total: number } | null;
        owner: { display_name: string | null } | null;
        images?: { url: string }[] | null;
        public: boolean | null;
      } | null)[];
      next: string | null;
    }

    const collected: UserPlaylist[] = [
      {
        spotifyId: LIKED_SONGS_ID,
        name: 'Liked Songs',
        trackCount: null,
        owner: null,
        artworkUrl: null,
        isPublic: false,
        snapshotId: null,
      },
    ];
    let url: string | null = '/me/playlists?limit=50';
    const seen = new Set<string>();
    while (url !== null && collected.length < 200) {
      if (seen.has(url)) throw new UpstreamError('Spotify returned repeated playlist pages.');
      seen.add(url);
      const page: Page = await this.#apiGet(discordId, url);
      collected.push(
        ...page.items
          .filter((item) => item !== null)
          .map((item) => ({
            spotifyId: item.id,
            name: item.name,
            trackCount: spotifyPlaylistCount(item),
            owner: item.owner?.display_name ?? null,
            artworkUrl: item.images?.[0]?.url ?? null,
            isPublic: item.public,
            snapshotId: item.snapshot_id,
          })),
      );
      url = page.next;
    }
    return collected.slice(0, 200);
  }

  /**
   * Tracks of a playlist (or Liked Songs), local files skipped.
   *
   * @param onPage - Receives each page as it arrives, so a caller can start
   *   on the first songs while Spotify is still sending the rest, and the
   *   entries of that page that cannot be used.
   */
  async playlistTracks(
    discordId: string,
    spotifyId: string,
    limit: number,
    onPage?: (tracks: readonly UserTrack[], leftOut: readonly LeftOutSong[]) => Promise<void>,
  ): Promise<UserTrack[]> {
    const collected: UserTrack[] = [];
    // Playlist items use the 2026 endpoint; Liked Songs retains /me/tracks.
    let url: string | null =
      spotifyId === LIKED_SONGS_ID
        ? '/me/tracks?limit=50'
        : `/playlists/${encodeURIComponent(spotifyId)}/items?limit=50`;
    const seen = new Set<string>();
    let position = 0;
    while (url !== null && collected.length < limit) {
      if (seen.has(url)) throw new UpstreamError('Spotify returned repeated track pages.');
      seen.add(url);
      // Support current and legacy keys; unavailable tracks are null.
      const page: {
        items: ({ track?: RawTrack | null; item?: RawTrack | null } | null)[];
        next: string | null;
      } = await this.#apiGet(discordId, url);
      if (!Array.isArray(page.items)) {
        throw new UpstreamError(
          'Spotify did not provide playlist tracks. In Development Mode, you must own or collaborate on the playlist.',
        );
      }
      const pageStart = collected.length;
      const leftOut: LeftOutSong[] = [];
      for (const item of page.items) {
        position += 1;
        const track = spotifyTrack(item);
        if (
          track != null &&
          track.is_local !== true &&
          Array.isArray(track.artists) &&
          typeof track.duration_ms === 'number'
        ) {
          collected.push(toUserTrack(track));
        } else {
          leftOut.push(unusableSpotifyEntry(track, position));
        }
      }
      const added = collected.slice(pageStart, limit);
      if (added.length > 0 || leftOut.length > 0) await onPage?.(added, leftOut);
      url = page.next;
    }
    return collected.slice(0, limit);
  }

  /**
   * Import (or re-sync) one Spotify playlist as a local playlist, with the same
   * rules as the dashboard. Returns `changed: false` when nothing differed.
   *
   * @param item - From a listing that may be minutes old, so a playlist's name
   *   and snapshot are asked for again.
   */
  async importItem(discordId: string, item: UserPlaylist): Promise<SpotifyImportResult> {
    const deadline = Date.now() + IMPORT_DEADLINE_MS;
    const user = await this.#prisma.user.findUnique({
      where: { discordId },
      select: { id: true },
    });
    if (user === null) {
      throw new NotFoundError('Link your Spotify account on the dashboard first.');
    }

    const get = <T>(path: string): Promise<T> => this.#apiGet<T>(discordId, path, deadline);
    const { spotifyId } = item;
    // Liked Songs has no snapshot, so it is always read.
    let { name } = item;
    let snapshotId: string | null = null;
    if (spotifyId !== LIKED_SONGS_ID) {
      const current = await get<{ name?: string; snapshot_id?: string }>(
        `/playlists/${encodeURIComponent(spotifyId)}?fields=name,snapshot_id`,
      );
      name = current.name ?? item.name;
      snapshotId = current.snapshot_id ?? null;
    }

    const unchanged = await syncedPlaylistIfCurrent(this.#prisma, {
      ownerId: user.id,
      spotifyId,
      snapshotId,
    });
    if (unchanged !== null) return toImportResult(unchanged);

    const list = await readSpotifySongs(get, spotifyId);
    const result = await syncPlaylistFromSpotify(this.#prisma, {
      ownerId: user.id,
      spotifyId,
      name,
      snapshotId,
      list,
    });

    logger.info(
      {
        discordId,
        spotifyId,
        status: result.status,
        added: result.added,
        removed: result.removed,
        tracks: result.total,
      },
      'Spotify import',
    );
    return toImportResult(result);
  }
}
