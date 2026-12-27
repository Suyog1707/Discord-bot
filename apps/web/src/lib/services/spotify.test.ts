import { ConflictError } from '@discord-music/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const listPlaylists = vi.fn<(token: string) => Promise<unknown>>();
const findUnique = vi.fn();
const updateMany = vi.fn();
const refreshTokens = vi.fn();
const findFirst = vi.fn();
const findMany = vi.fn();
const upsert = vi.fn();
const deleteMany = vi.fn();
const deleteOne = vi.fn();
const getPlaylistMeta = vi.fn();
const spotifyGet = vi.fn();
const syncedPlaylistIfCurrent = vi.fn();
const syncPlaylistFromSpotify = vi.fn();
vi.mock('@/lib/spotify/client', () => ({
  listPlaylists: (t: string): Promise<unknown> => listPlaylists(t),
  exchangeCode: () =>
    Promise.resolve({ accessToken: 'a', refreshToken: 'r', expiresAt: new Date(), scopes: 'x' }),
  getProfile: () => Promise.resolve({ id: 'me', display_name: 'Me' }),
  getPlaylistMeta: (...args: unknown[]): unknown => getPlaylistMeta(...args),
  refreshTokens: (...args: unknown[]): unknown => refreshTokens(...args),
  spotifyGet: (...args: unknown[]): unknown => spotifyGet(...args),
}));
vi.mock('@discord-music/database', () => ({
  syncedPlaylistIfCurrent: (...args: unknown[]): unknown => syncedPlaylistIfCurrent(...args),
  syncPlaylistFromSpotify: (...args: unknown[]): unknown => syncPlaylistFromSpotify(...args),
}));
vi.mock('@/lib/crypto', () => ({
  decryptToken: (v: string) => (v === 'unreadable' ? null : v),
  encryptToken: (v: string) => v,
}));
vi.mock('@/lib/logger', () => ({ getLogger: () => ({ child: () => ({ info: vi.fn() }) }) }));
vi.mock('@/lib/db', () => ({
  getDb: () => ({
    spotifyAccount: { findUnique, updateMany, upsert, deleteMany, delete: deleteOne },
    playlist: { findMany, findFirst },
  }),
}));

import {
  completeLink,
  disconnectSpotify,
  getValidAccessToken,
  importSpotifyItem,
  listImportable,
  syncSpotifyPlaylist,
} from './spotify';
import { clearUserCache } from './user-cache';

const summary = (id: string, owner: string | undefined, collaborative?: boolean) => ({
  id,
  name: id,
  snapshot_id: 's',
  tracks: { total: 3 },
  owner: owner === undefined ? null : { id: owner, display_name: owner },
  public: false,
  ...(collaborative === undefined ? {} : { collaborative }),
});

beforeEach(() => {
  vi.clearAllMocks();
  clearUserCache('user');
  clearUserCache('spotify:user');
  findMany.mockResolvedValue([]);
  deleteMany.mockResolvedValue({ count: 1 });
  deleteOne.mockResolvedValue({});
  findUnique.mockResolvedValue({
    id: 'a',
    spotifyId: 'me',
    displayName: 'Me',
    country: null,
    scopes: 'x',
    createdAt: new Date(),
    autoplayOptIn: false,
    accessToken: 'tok',
    refreshToken: 'ref',
    expiresAt: new Date(Date.now() + 3_600_000),
  });
});

describe('listImportable ownership flag', () => {
  it('blocks only playlists someone else owns and nobody shares with you', async () => {
    listPlaylists.mockResolvedValue([
      summary('owned', 'me'),
      summary('collab', 'friend', true),
      summary('foreign', 'friend', false),
      summary('foreign-unflagged', 'friend'),
    ]);
    const items = await listImportable('user');
    const blocked = Object.fromEntries(items.map((i) => [i.spotifyId, i.importBlocked]));
    expect(blocked).toEqual({
      'liked-songs': false,
      owned: false,
      collab: false,
      foreign: true,
      'foreign-unflagged': true,
    });
  });

  it('does not warn when the owner is unknown', async () => {
    listPlaylists.mockResolvedValue([summary('mystery', undefined)]);
    const items = await listImportable('user');
    expect(items.find((i) => i.spotifyId === 'mystery')?.importBlocked).toBe(false);
  });
});

const result = (status: string) => ({
  playlistId: 'p',
  name: 'Mix',
  status,
  added: 2,
  removed: 1,
  total: 7,
  skipped: [{ title: 'Home file', artist: 'Me', reason: 'local_file' }],
  notRead: 3,
});
const song = { id: 's1', name: 'Song', duration_ms: 1000, artists: [{ name: 'Artist' }] };

describe('import and sync', () => {
  beforeEach(() => {
    getPlaylistMeta.mockResolvedValue({ name: 'Mix', snapshot_id: 'snap' });
    syncedPlaylistIfCurrent.mockResolvedValue(null);
    spotifyGet.mockResolvedValue({ items: [{ item: song }], total: 1, next: null });
    syncPlaylistFromSpotify.mockResolvedValue(result('updated'));
    findFirst.mockResolvedValue({ spotifyId: 'sp' });
  });

  it('does not read the songs when the snapshot is the saved one', async () => {
    syncedPlaylistIfCurrent.mockResolvedValue(result('up_to_date'));

    await expect(syncSpotifyPlaylist('user', 'p')).resolves.toEqual({
      ...result('up_to_date'),
      trackCount: 7,
      changed: false,
    });
    expect(syncedPlaylistIfCurrent).toHaveBeenCalledWith(expect.anything(), {
      ownerId: 'user',
      spotifyId: 'sp',
      playlistId: 'p',
      snapshotId: 'snap',
    });
    expect(spotifyGet).not.toHaveBeenCalled();
    expect(syncPlaylistFromSpotify).not.toHaveBeenCalled();
  });

  it('reads the snapshot, then the songs, and returns the whole result', async () => {
    await expect(importSpotifyItem('user', 'sp')).resolves.toEqual({
      ...result('updated'),
      trackCount: 7,
      changed: true,
    });
    expect(getPlaylistMeta.mock.invocationCallOrder[0]).toBeLessThan(
      spotifyGet.mock.invocationCallOrder[0] ?? 0,
    );
    expect(syncPlaylistFromSpotify.mock.calls[0]?.[1]).toMatchObject({
      ownerId: 'user',
      spotifyId: 'sp',
      name: 'Mix',
      snapshotId: 'snap',
      list: { complete: true, songs: [{ spotifyId: 's1' }] },
    });
    expect(syncPlaylistFromSpotify.mock.calls[0]?.[1]).not.toHaveProperty('playlistId');
    // One deadline covers every Spotify request.
    expect(spotifyGet.mock.calls[0]?.[2]).toBe(getPlaylistMeta.mock.calls[0]?.[2]);
  });

  it('always reads Liked Songs, which has no snapshot', async () => {
    await importSpotifyItem('user', 'liked-songs');

    expect(getPlaylistMeta).not.toHaveBeenCalled();
    expect(spotifyGet.mock.calls[0]?.[1]).toBe('/me/tracks?limit=50');
    expect(syncPlaylistFromSpotify.mock.calls[0]?.[1]).toMatchObject({
      name: 'Liked Songs',
      snapshotId: null,
    });
  });

  it('changes nothing when Spotify sends no songs for a playlist that has some', async () => {
    spotifyGet.mockResolvedValue({ items: [], total: 5, next: null });

    await expect(syncSpotifyPlaylist('user', 'p')).rejects.toThrow('sent no songs');
    expect(syncPlaylistFromSpotify).not.toHaveBeenCalled();
  });

  it('says a failed sync changed nothing, keeping the kind of error', async () => {
    syncPlaylistFromSpotify.mockImplementation(() =>
      Promise.reject(new ConflictError('Try again.', { details: { a: 1 } })),
    );

    await expect(syncSpotifyPlaylist('user', 'p')).rejects.toMatchObject({
      name: 'ConflictError',
      statusCode: 409,
      details: { a: 1 },
      message: 'Try again. Your playlist was not changed.',
    });
    await expect(importSpotifyItem('user', 'sp')).rejects.toThrow(/^Try again\.$/u);
  });

  it('keeps the Spotify list after a sync, with fresh saved copies', async () => {
    listPlaylists.mockResolvedValue([summary('sp', 'me')]);
    await listImportable('user');

    syncPlaylistFromSpotify.mockRejectedValueOnce(new Error('down'));
    await expect(importSpotifyItem('user', 'sp')).rejects.toThrow('down');
    await importSpotifyItem('user', 'sp');
    findMany.mockResolvedValue([{ id: 'p', spotifyId: 'sp' }]);
    const items = await listImportable('user');

    expect(items.find((i) => i.spotifyId === 'sp')?.importedPlaylistId).toBe('p');
    expect(listPlaylists).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['linking', () => completeLink('user', 'code')],
    ['disconnecting', () => disconnectSpotify('user')],
    [
      'a refused token',
      async () => {
        findUnique.mockResolvedValueOnce({ id: 'a', accessToken: 'unreadable', refreshToken: 'r' });
        await expect(getValidAccessToken('user')).rejects.toThrow('connect it again');
      },
    ],
  ])('asks Spotify again after %s', async (_name, change) => {
    listPlaylists.mockResolvedValue([]);
    await listImportable('user');
    await change();
    await listImportable('user');
    expect(listPlaylists).toHaveBeenCalledTimes(2);
  });

  it('refuses a playlist that is not the user\u2019s or not from Spotify', async () => {
    findFirst.mockResolvedValueOnce(null);
    await expect(syncSpotifyPlaylist('user', 'p')).rejects.toThrow('Playlist not found.');
    findFirst.mockResolvedValueOnce({ spotifyId: null });
    await expect(syncSpotifyPlaylist('user', 'p')).rejects.toThrow('not imported from Spotify');
    expect(getPlaylistMeta).not.toHaveBeenCalled();
  });
});

describe('refreshing an expired token', () => {
  beforeEach(() => {
    findUnique.mockResolvedValue({
      id: 'a',
      spotifyId: 'me',
      accessToken: 'old',
      refreshToken: 'ref-a',
      expiresAt: new Date(0),
    });
    refreshTokens.mockResolvedValue({
      accessToken: 'new',
      refreshToken: 'ref-a2',
      expiresAt: new Date(),
    });
  });

  it('writes only over the refresh token it read', async () => {
    updateMany.mockResolvedValue({ count: 1 });
    await expect(getValidAccessToken('user')).resolves.toBe('new');
    expect(updateMany.mock.calls[0]?.[0]).toMatchObject({
      where: { id: 'a', refreshToken: 'ref-a' },
    });
  });

  it('gives no token when another account was linked meanwhile', async () => {
    updateMany.mockImplementation(() => {
      findUnique.mockResolvedValue({ spotifyId: 'other' });
      return Promise.resolve({ count: 0 });
    });
    await expect(getValidAccessToken('user')).rejects.toThrow('Please try again.');
  });

  it('still answers when another request refreshed the same account first', async () => {
    updateMany.mockResolvedValue({ count: 0 });
    await expect(getValidAccessToken('user')).resolves.toBe('new');
  });
});
