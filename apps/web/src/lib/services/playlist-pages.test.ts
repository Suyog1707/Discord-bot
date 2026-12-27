// @vitest-environment node
import { UpstreamError } from '@discord-music/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  findMany: vi.fn(),
  deleteMany: vi.fn(),
  account: vi.fn(),
  listPlaylists: vi.fn(),
}));
vi.mock('@/lib/db', () => ({
  getDb: () => ({
    playlist: {
      findFirst: mocks.findFirst,
      findMany: mocks.findMany,
      deleteMany: mocks.deleteMany,
    },
    spotifyAccount: {
      // The link itself, or the whole row when a token is wanted.
      findUnique: mocks.account,
    },
  }),
}));
vi.mock('@/lib/spotify/client', () => ({ listPlaylists: mocks.listPlaylists }));
vi.mock('@/lib/crypto', () => ({ decryptToken: (v: string) => v, encryptToken: (v: string) => v }));

import { getPlaylistPage, getPlaylistsPage, pagePlaylistTracks } from './playlist-pages';
import { readPlaylistPageQuery } from './playlist-pages';
import { deletePlaylist, listPlaylists } from './playlists';
import { syncInfo } from './spotify';
import { clearUserCache } from './user-cache';

const song = (id: string, title: string, author: string, added = 0) => ({
  id,
  title,
  author,
  durationMs: 1000,
  uri: null,
  artworkUrl: null,
  fromSpotify: false,
  createdAt: new Date(added),
});
const playlist = (tracks: ReturnType<typeof song>[], spotifyId: string | null = null) => ({
  id: 'p',
  name: 'Mix',
  description: null,
  visibility: 'PRIVATE',
  folder: null,
  spotifyId,
  syncedAt: null,
  tracks,
});
const row = (id: string, spotifyId: string | null) => ({ id, spotifyId, syncedAt: null });
const account = {
  id: 'a',
  spotifyId: 'me',
  displayName: 'Me',
  accessToken: 't',
  refreshToken: 'r',
  expiresAt: new Date(Date.now() + 3_600_000),
};
const theirs = (id: string) => ({
  id,
  name: id,
  owner: { id: 'friend', display_name: 'Friend' },
  tracks: { total: 1 },
});

const ids = (page: { items: readonly { id: string }[] }) => page.items.map((item) => item.id);

beforeEach(() => {
  vi.resetAllMocks();
  for (const user of ['u', 'other']) {
    clearUserCache(user);
    clearUserCache(`spotify:${user}`);
  }
  mocks.account.mockResolvedValue(account);
  mocks.findMany.mockResolvedValue([]);
  mocks.listPlaylists.mockResolvedValue([]);
});
afterEach(() => {
  vi.useRealTimers();
});

describe('the songs of a playlist', () => {
  const songs = [
    song('1', 'beta', 'Zed', 1),
    song('2', 'Alpha', 'Young', 3),
    song('3', 'alpha', 'Young', 2),
    song('4', 'Gamma Ray', 'Abba', 3),
  ];
  beforeEach(() => {
    mocks.findFirst.mockResolvedValue(playlist(songs));
  });

  it.each([
    ['position', ['1', '2', '3', '4']],
    ['title', ['2', '3', '1', '4']],
    ['artist', ['4', '2', '3', '1']],
    ['newest', ['2', '4', '3', '1']],
  ] as const)('sorts by %s, settling ties by position', async (sort, expected) => {
    expect(ids(await pagePlaylistTracks('u', 'p', { sort }))).toEqual(expected);
    // Sorting left the cached songs alone.
    expect(ids(await pagePlaylistTracks('u', 'p'))).toEqual(['1', '2', '3', '4']);
    expect(mocks.findFirst).toHaveBeenCalledTimes(1);
  });

  it('wants every word in the title or the artist, ignoring case', async () => {
    expect(await pagePlaylistTracks('u', 'p', { q: 'RAY abba' })).toMatchObject({ total: 1 });
    expect(await pagePlaylistTracks('u', 'p', { q: 'alpha abba' })).toMatchObject({ total: 0 });
  });

  it('pages with a cursor', async () => {
    const first = await pagePlaylistTracks('u', 'p', { limit: 3 });
    expect([ids(first), first.total]).toEqual([['1', '2', '3'], 4]);
    const second = await pagePlaylistTracks('u', 'p', { limit: 3, cursor: first.nextCursor });
    expect([ids(second), second.nextCursor]).toEqual([['4'], null]);
  });

  const many = Array.from({ length: 200 }, (_, index) =>
    song(`s${String(index)}`, 'Song', 'Artist'),
  );

  it.each([
    ['the last song seen was removed, with many before it', playlist(many.slice(150))],
    [
      'a sync moved the last song seen to the end',
      { ...playlist([...many.slice(150), ...many.slice(0, 150)]), syncedAt: new Date(5) },
    ],
  ])('starts over when %s', async (_name, after) => {
    mocks.findFirst.mockResolvedValue(playlist(many));
    let page = await pagePlaylistTracks('u', 'p', { limit: 100 });
    page = await pagePlaylistTracks('u', 'p', { limit: 50, cursor: page.nextCursor });

    clearUserCache('u');
    mocks.findFirst.mockResolvedValue(after);
    const next = await pagePlaylistTracks('u', 'p', { cursor: page.nextCursor });
    expect(next.items[0]?.id).toBe('s150');
    // And goes on from there.
    expect(next.total).toBe(after.tracks.length);
    if (next.nextCursor !== null) {
      const last = await pagePlaylistTracks('u', 'p', { cursor: next.nextCursor });
      expect(last.items[0]?.id).toBe(after.tracks[50]?.id);
    }
  });

  it('refuses a junk cursor and one made under another sort', async () => {
    const { nextCursor } = await pagePlaylistTracks('u', 'p', { limit: 1 });
    for (const query of [{ cursor: 'junk' }, { cursor: nextCursor, sort: 'title' as const }]) {
      await expect(pagePlaylistTracks('u', 'p', query)).rejects.toThrow('Invalid list cursor.');
    }
  });

  it('reads the address, taking empty parameters as absent', () => {
    expect(readPlaylistPageQuery(new URLSearchParams('q=&sort=&limit=7&cursor='))).toEqual({
      limit: 7,
    });
    for (const bad of ['limit=0', 'limit=101', 'sort=loudest']) {
      expect(() => readPlaylistPageQuery(new URLSearchParams(bad))).toThrow('Invalid list query.');
    }
  });

  it('gives the page its totals and covers, without positions', async () => {
    const page = await getPlaylistPage('u', 'p');
    expect(page.playlist).toMatchObject({ trackCount: 4, totalMs: 4000, sync: null });
    expect(page.playlist.covers).toHaveLength(4);
    expect(page.tracks.items[0]).not.toHaveProperty('createdAt');
    expect(mocks.account).not.toHaveBeenCalled();
  });

  it('never gives one user the playlist cached for another', async () => {
    await pagePlaylistTracks('u', 'p');
    mocks.findFirst.mockResolvedValue(null);
    await expect(pagePlaylistTracks('other', 'p')).rejects.toThrow('Playlist not found.');
    await expect(getPlaylistPage('other', 'p')).rejects.toThrow('Playlist not found.');
    expect(mocks.findFirst.mock.calls.at(-1)?.[0]).toMatchObject({
      where: { id: 'p', ownerId: 'other' },
    });
  });

  it('is read again after a write, even a failed one', async () => {
    await pagePlaylistTracks('u', 'p');
    mocks.deleteMany.mockRejectedValue(new Error('down'));
    await expect(deletePlaylist('u', 'p')).rejects.toThrow('down');
    await pagePlaylistTracks('u', 'p');
    expect(mocks.findFirst).toHaveBeenCalledTimes(2);
  });
});

describe('what a playlist can do about Spotify', () => {
  const link = { spotifyId: 'me', displayName: 'Me' };
  const list = { status: 'ready', playlists: [theirs('sp')] } as never;

  it('says nothing for one that is not from Spotify', () => {
    expect(syncInfo(row('p', null), link, list)).toBeNull();
  });

  it('asks to connect, or says whose playlist it has to be', () => {
    expect(syncInfo(row('p', 'sp'), null, null)).toMatchObject({
      allowed: false,
      reason: 'Connect Spotify in Settings to re-sync.',
    });
    expect(syncInfo(row('p', 'sp'), link, list)).toMatchObject({
      allowed: false,
      reason: 'Spotify only lets you re-sync playlists you own or collaborate on.',
    });
  });

  it.each([
    ['not asked', null],
    ['slow', { status: 'slow' } as const],
    ['not listed', { status: 'ready', playlists: [] } as const],
  ])('allows it when Spotify is %s', (_name, unknown) => {
    expect(syncInfo(row('p', 'sp'), link, unknown)).toMatchObject({ allowed: true, reason: null });
  });
});

describe('the playlists page', () => {
  const card = { ...row('p', 'sp'), name: 'Mix', tracks: [] };

  it('lists only what is not imported yet, Liked Songs included', async () => {
    mocks.findMany.mockResolvedValue([card, row('l', 'liked-songs')]);
    mocks.listPlaylists.mockResolvedValue([theirs('sp'), theirs('new')]);
    const page = await getPlaylistsPage('u');
    expect(page.spotify).toMatchObject({ linked: true, displayName: 'Me' });
    expect(page.spotify.imports).toMatchObject({
      status: 'ready',
      items: [{ spotifyId: 'new', importBlocked: true }],
    });
    expect(page.playlists[0]?.sync?.allowed).toBe(false);
  });

  it('does not call Spotify without a link', async () => {
    mocks.account.mockResolvedValue(null);
    mocks.findMany.mockResolvedValue([card]);
    const page = await getPlaylistsPage('u');
    expect(page.spotify).toEqual({ linked: false, displayName: null, imports: null });
    expect(page.playlists[0]?.sync?.allowed).toBe(false);
    expect(mocks.listPlaylists).not.toHaveBeenCalled();
  });

  it('stops waiting for a slow Spotify, which goes on into the cache', async () => {
    vi.useFakeTimers();
    mocks.listPlaylists.mockImplementation(
      () => new Promise((resolve) => setTimeout(resolve, 5_000, [theirs('new')])),
    );
    const page = getPlaylistsPage('u');
    await vi.advanceTimersByTimeAsync(1_500);
    expect((await page).spotify.imports).toEqual({ status: 'slow' });

    await vi.advanceTimersByTimeAsync(3_500);
    expect((await getPlaylistsPage('u')).spotify.imports).toMatchObject({ status: 'ready' });
    expect(mocks.listPlaylists).toHaveBeenCalledTimes(1);
  });

  it('keeps the page when Spotify fails, early or late', async () => {
    mocks.listPlaylists.mockRejectedValueOnce(new UpstreamError('Spotify is down.'));
    expect((await getPlaylistsPage('u')).spotify.imports).toEqual({
      status: 'failed',
      message: 'Spotify is down.',
    });

    vi.useFakeTimers();
    clearUserCache('spotify:u');
    mocks.listPlaylists.mockImplementation(
      () =>
        new Promise((_resolve, reject) => setTimeout(reject, 5_000, new UpstreamError('Late.'))),
    );
    const page = getPlaylistsPage('u');
    await vi.advanceTimersByTimeAsync(1_500);
    expect((await page).spotify.imports).toEqual({ status: 'slow' });
    // An unhandled rejection here would fail the run.
    await vi.advanceTimersByTimeAsync(3_500);
  });

  it('makes the list of cards wait only 300 ms for Spotify', async () => {
    vi.useFakeTimers();
    mocks.findMany.mockResolvedValue([card]);
    mocks.listPlaylists.mockReturnValue(new Promise(() => undefined));
    const cards = listPlaylists('u');
    await vi.advanceTimersByTimeAsync(300);
    expect((await cards)[0]?.sync).toMatchObject({ allowed: true });
  });
});
