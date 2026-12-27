// @vitest-environment node
/**
 * The website's own playlist functions against a real Postgres, with only
 * Spotify's HTTP answers made up. Same disposable database as
 * playlist-sync.integration.test.ts:
 *
 *   SYNC_TEST_DATABASE_URL=postgresql://… pnpm exec vitest run playlist-callers
 */
import { PrismaClient } from '@discord-music/database';
import { AppError, ConflictError, NotFoundError } from '@discord-music/shared';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const url = process.env.SYNC_TEST_DATABASE_URL;

const mocks = vi.hoisted(() => ({ db: null as PrismaClient | null }));
vi.mock('@/lib/db', () => ({ getDb: () => mocks.db }));
vi.mock('@/lib/env', () => ({
  getEnv: () => ({
    NEXTAUTH_SECRET: 'test-only',
    SPOTIFY_CLIENT_ID: 'client',
    SPOTIFY_CLIENT_SECRET: 'test-only',
  }),
}));
vi.mock('@/lib/logger', () => ({ getLogger: () => ({ child: () => ({ info: vi.fn() }) }) }));

const { encryptToken } = await import('@/lib/crypto');
const { addTrackToPlaylist, removeTrackFromPlaylist } = await import('./playlists');
const { importSpotifyItem, syncSpotifyPlaylist } = await import('./spotify');

const PAGE = 50;
const API = 'https://api.spotify.com';

const range = (count: number, prefix = 's'): string[] =>
  Array.from({ length: count }, (_, index) => `${prefix}${String(index)}`);

interface FakePlaylist {
  songs: readonly string[];
  snapshot: string;
  /** Answers a page of songs in place of the real one. */
  page?: (offset: number) => Response | undefined;
}

describe.runIf(url !== undefined)('website playlists on PostgreSQL', { timeout: 60_000 }, () => {
  const target = new URL(url ?? 'postgresql://test:test@127.0.0.1:1/sync_test');
  target.searchParams.set('connection_limit', '15');
  const db = new PrismaClient({ datasourceUrl: target.href });
  mocks.db = db;

  const run = `callers-${String(Date.now())}`;
  const users: string[] = [];
  const spotify = new Map<string, FakePlaylist>();
  let requests: string[] = [];

  function answer(input: string | URL | Request): Response {
    const at = new URL(input instanceof Request ? input.url : input);
    if (at.origin !== API) throw new Error(`Unexpected request to ${at.origin}`);
    requests.push(at.pathname);
    const [, id, items] = /^\/v1\/playlists\/([^/]+)(\/items)?$/u.exec(at.pathname) ?? [];
    const liked = at.pathname === '/v1/me/tracks';
    const playlist = spotify.get(liked ? 'liked-songs' : (id ?? ''));
    if (playlist === undefined) return Response.json({}, { status: 404 });
    if (!liked && items === undefined) {
      return Response.json({ name: 'From Spotify', snapshot_id: playlist.snapshot });
    }
    const offset = Number(at.searchParams.get('offset') ?? 0);
    const next = new URL(at);
    next.searchParams.set('offset', String(offset + PAGE));
    return (
      playlist.page?.(offset) ??
      Response.json({
        items: playlist.songs.slice(offset, offset + PAGE).map((song) => ({
          item: {
            id: song,
            name: `Song ${song}`,
            duration_ms: 1000,
            artists: [{ name: 'Artist' }],
          },
        })),
        total: playlist.songs.length,
        next: offset + PAGE < playlist.songs.length ? next.href : null,
      })
    );
  }

  beforeEach(() => {
    spotify.clear();
    requests = [];
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL | Request) => {
        // Long enough for other work to get in between two pages.
        await new Promise((resolve) => setTimeout(resolve, 2));
        return answer(input);
      }),
    );
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await db.user.deleteMany({ where: { id: { in: users } } });
    await db.$disconnect();
  });

  async function newUser(): Promise<string> {
    const id = `${run}-${String(users.length)}`;
    await db.user.create({
      data: {
        id,
        discordId: id,
        username: 'listener',
        spotify: {
          create: {
            spotifyId: id,
            accessToken: encryptToken('access'),
            refreshToken: encryptToken('refresh'),
            scopes: '',
            expiresAt: new Date(Date.now() + 3_600_000),
          },
        },
      },
    });
    users.push(id);
    return id;
  }

  const readRows = (playlistId: string) =>
    db.playlistTrack.findMany({ where: { playlistId }, orderBy: { position: 'asc' } });
  const everything = (ownerId: string) =>
    db.playlist.findMany({
      where: { ownerId },
      orderBy: { id: 'asc' },
      include: { tracks: { orderBy: { id: 'asc' } } },
    });

  /** Song names in order, once positions and the stored count are right. */
  async function songsOf(playlistId: string): Promise<string[]> {
    const rows = await readRows(playlistId);
    expect(rows.map((row) => row.position)).toEqual(rows.map((_, index) => index));
    const { trackCount } = await db.playlist.findUniqueOrThrow({ where: { id: playlistId } });
    expect(trackCount).toBe(rows.length);
    return rows.map((row) =>
      row.fromSpotify ? row.identifier.replace('spotify:track:', '') : `own:${row.identifier}`,
    );
  }

  const add = (userId: string, playlistId: string, name: string) =>
    addTrackToPlaylist(userId, playlistId, {
      encoded: 'audio',
      identifier: name,
      title: `Own ${name}`,
      author: 'Somebody',
      durationMs: 1,
      source: 'youtube',
    });

  it('imports, skips an unchanged playlist, and re-syncs after changes on both sides', async () => {
    const user = await newUser();
    const mix: FakePlaylist = { songs: range(120), snapshot: 'one' };
    spotify.set('mix', mix);
    const first = await importSpotifyItem(user, 'mix');
    expect(first).toMatchObject({
      name: 'From Spotify',
      status: 'imported',
      added: 120,
      changed: true,
      trackCount: 120,
    });
    const { playlistId } = first;

    requests = [];
    for (const again of [importSpotifyItem(user, 'mix'), syncSpotifyPlaylist(user, playlistId)]) {
      expect(await again).toMatchObject({ playlistId, status: 'up_to_date', changed: false });
    }
    expect(requests).toEqual(['/v1/playlists/mix', '/v1/playlists/mix']);

    await add(user, playlistId, 'x');
    const removed = (await readRows(playlistId))[7];
    await removeTrackFromPlaylist(user, playlistId, removed?.id ?? '');
    expect(await songsOf(playlistId)).toHaveLength(120);

    // Same snapshot on Spotify, but the edits here make it compare again.
    expect(await syncSpotifyPlaylist(user, playlistId)).toMatchObject({ added: 1, removed: 0 });
    expect(await songsOf(playlistId)).toEqual([...range(120), 'own:x']);

    mix.songs = ['new', ...range(119)];
    mix.snapshot = 'two';
    expect(await importSpotifyItem(user, 'mix')).toMatchObject({
      playlistId,
      status: 'updated',
      added: 1,
      removed: 1,
      total: 121,
    });
    expect(await songsOf(playlistId)).toEqual(['new', ...range(119), 'own:x']);
  });

  it('reads Liked Songs every time', async () => {
    const user = await newUser();
    const liked: FakePlaylist = { songs: range(60), snapshot: '' };
    spotify.set('liked-songs', liked);
    const { playlistId, name } = await importSpotifyItem(user, 'liked-songs');
    expect(name).toBe('Liked Songs');
    liked.songs = range(59).reverse();
    expect(await syncSpotifyPlaylist(user, playlistId)).toMatchObject({ added: 0, removed: 1 });
    expect(await songsOf(playlistId)).toEqual(liked.songs);
  });

  it.each<[string, (offset: number) => Response | undefined]>([
    [
      'a failing second page',
      (offset) => (offset === 0 ? undefined : new Response('{}', { status: 500 })),
    ],
    [
      'a rate limit too long to wait out',
      (offset) =>
        offset === 0
          ? undefined
          : new Response('{}', { status: 429, headers: { 'Retry-After': '600' } }),
    ],
    ['no songs but a total', () => Response.json({ items: [], total: 120, next: null })],
    ['an answer without songs', () => Response.json({ total: 120 })],
    ['something that is not JSON', () => new Response('<html>')],
  ])('leaves the playlist as it was after %s', async (_name, page) => {
    const user = await newUser();
    spotify.set('mix', { songs: range(120), snapshot: 'one' });
    const { playlistId } = await importSpotifyItem(user, 'mix');
    await add(user, playlistId, 'x');
    const before = await everything(user);

    spotify.set('mix', { songs: range(110), snapshot: 'two', page });
    await expect(syncSpotifyPlaylist(user, playlistId)).rejects.toBeInstanceOf(AppError);
    await expect(importSpotifyItem(user, 'mix')).rejects.toBeInstanceOf(AppError);
    expect(await everything(user)).toEqual(before);
  });

  it('only lets the owner sync and edit, and only a Spotify copy sync', async () => {
    const [user, other] = [await newUser(), await newUser()];
    spotify.set('mix', { songs: range(3), snapshot: 'one' });
    const { playlistId } = await importSpotifyItem(user, 'mix');
    const plain = await db.playlist.create({ data: { ownerId: user, name: 'Plain' } });
    const before = await everything(user);
    const row = (await readRows(playlistId))[0]?.id ?? '';
    for (const attempt of [
      () => syncSpotifyPlaylist(other, playlistId),
      () => add(other, playlistId, 'x'),
      () => removeTrackFromPlaylist(other, playlistId, row),
      () => removeTrackFromPlaylist(user, plain.id, row),
    ]) {
      await expect(attempt()).rejects.toBeInstanceOf(NotFoundError);
    }
    await expect(syncSpotifyPlaylist(user, plain.id)).rejects.toBeInstanceOf(ConflictError);
    expect(await everything(user)).toEqual(before);
  });

  it('survives adding and removing songs during syncs', async () => {
    const user = await newUser();
    const mix: FakePlaylist = { songs: range(70), snapshot: 'start' };
    spotify.set('mix', mix);
    const { playlistId } = await importSpotifyItem(user, 'mix');
    await add(user, playlistId, 'first');
    let kept = ['first'];

    for (let round = 0; round < 30; round += 1) {
      const name = String(round);
      mix.songs = round % 2 === 0 ? [...range(5, `r${name}-`), ...range(70)] : range(65).reverse();
      mix.snapshot = `round-${name}`;
      const rows = await readRows(playlistId);
      const leaving = rows.find((row) => row.identifier === kept[0])?.id ?? '';
      const spotifyRow = rows.find((row) => row.identifier === `spotify:track:s${name}`)?.id ?? '';
      await Promise.all([
        add(user, playlistId, `a${name}`),
        syncSpotifyPlaylist(user, playlistId),
        removeTrackFromPlaylist(user, playlistId, leaving),
        add(user, playlistId, `b${name}`),
        importSpotifyItem(user, 'mix'),
        removeTrackFromPlaylist(user, playlistId, spotifyRow),
        add(user, playlistId, `c${name}`),
      ]);

      const own = (await songsOf(playlistId))
        .filter((song) => song.startsWith('own:'))
        .map((song) => song.slice(4));
      kept = kept.slice(1);
      expect(own.slice(0, kept.length)).toEqual(kept);
      expect(own.slice(kept.length).sort()).toEqual([`a${name}`, `b${name}`, `c${name}`]);
      kept = own;

      await syncSpotifyPlaylist(user, playlistId);
      expect(await songsOf(playlistId)).toEqual([
        ...mix.songs,
        ...kept.map((song) => `own:${song}`),
      ]);
    }
  });
});
