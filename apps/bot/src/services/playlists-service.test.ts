import { beforeEach, describe, expect, it, vi } from 'vitest';
import { LIMITS } from '@discord-music/shared';

const lock = vi.hoisted(() => ({
  editPlaylistTracks: vi.fn(),
  closePlaylistGap: vi.fn(),
}));
vi.mock('@discord-music/database', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...lock,
}));

const { PlaylistsService } = await import('./playlists-service.js');

const ref = { discordId: '123', username: 'listener', guildId: null };
const track = {
  encoded: 'enc',
  identifier: 'youtube:a',
  title: 'Song',
  author: 'Artist',
  durationMs: 1000,
  uri: null,
  artworkUrl: null,
  source: 'youtube',
} as never;

/** `locked` is the row as read under the lock, newer than the one found by name. */
function setup(locked: { trackCount: number }) {
  const tx = {
    playlistTrack: {
      findFirst: vi.fn(() => Promise.resolve<{ position: number } | null>(null)),
      findUnique: vi.fn(() => Promise.resolve<{ id: string; position: number } | null>(null)),
      create: vi.fn((_args: { data: { position: number } }) => Promise.resolve({})),
      delete: vi.fn(() => Promise.resolve({})),
    },
    playlist: { update: vi.fn((_args: unknown) => Promise.resolve({ id: 'p1', name: 'Mix' })) },
  };
  lock.editPlaylistTracks.mockImplementation(
    (_db: unknown, _where: unknown, edit: (t: unknown, playlist: unknown) => unknown) =>
      Promise.resolve(edit(tx, { id: 'p1', name: 'Mix', ...locked })),
  );
  const prisma = {
    playlist: {
      findFirst: vi.fn(() =>
        Promise.resolve({ id: 'p1', ownerId: 'user-1', name: 'Mix', trackCount: 0 }),
      ),
    },
  };
  return { tx, prisma, service: new PlaylistsService(prisma as never) };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('addTrack', () => {
  it('adds after the highest position, under the lock', async () => {
    const { tx, prisma, service } = setup({ trackCount: 2 });
    tx.playlistTrack.findFirst.mockResolvedValue({ position: 6 });

    expect(await service.addTrack(ref, 'mix', track)).toEqual({ id: 'p1', name: 'Mix' });

    expect(lock.editPlaylistTracks).toHaveBeenCalledWith(
      prisma,
      { playlistId: 'p1', ownerId: 'user-1' },
      expect.any(Function),
    );
    expect(tx.playlistTrack.create.mock.calls[0]?.[0].data.position).toBe(7);
    expect(tx.playlist.update).toHaveBeenCalledWith({
      where: { id: 'p1' },
      data: { trackCount: { increment: 1 } },
    });
  });

  it('starts an empty playlist at position 0', async () => {
    const { tx, service } = setup({ trackCount: 0 });
    await service.addTrack(ref, 'mix', track);
    expect(tx.playlistTrack.create.mock.calls[0]?.[0].data.position).toBe(0);
  });

  it('refuses when the locked row is full', async () => {
    const { tx, service } = setup({ trackCount: LIMITS.PLAYLIST_MAX_TRACKS });
    await expect(service.addTrack(ref, 'mix', track)).rejects.toThrow('**Mix** is full');
    expect(tx.playlistTrack.create).not.toHaveBeenCalled();
  });
});

describe('removeTrack', () => {
  it('removes the song found under the lock and closes the gap', async () => {
    const { tx, service } = setup({ trackCount: 3 });
    const row = { id: 't2', position: 1 };
    tx.playlistTrack.findUnique.mockResolvedValue(row);

    const result = await service.removeTrack(ref, 'mix', 2);

    expect(result).toMatchObject({ playlist: { name: 'Mix' }, removed: row });
    expect(tx.playlistTrack.findUnique).toHaveBeenCalledWith({
      where: { playlistId_position: { playlistId: 'p1', position: 1 } },
    });
    expect(tx.playlistTrack.delete).toHaveBeenCalledWith({ where: { id: 't2' } });
    expect(lock.closePlaylistGap).toHaveBeenCalledWith(tx, 'p1', 1);
    expect(tx.playlist.update).toHaveBeenCalledWith({
      where: { id: 'p1' },
      data: { trackCount: { decrement: 1 } },
    });
  });

  it('names the playlist when there is no such track', async () => {
    const { tx, service } = setup({ trackCount: 3 });
    await expect(service.removeTrack(ref, 'mix', 9)).rejects.toThrow(
      '**Mix** has no track 9 (3 total).',
    );
    expect(tx.playlistTrack.delete).not.toHaveBeenCalled();
    expect(lock.closePlaylistGap).not.toHaveBeenCalled();
  });
});
