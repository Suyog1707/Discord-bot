import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const tx = {
    playlist: { update: vi.fn() },
    playlistTrack: { aggregate: vi.fn(), create: vi.fn(), delete: vi.fn(), findFirst: vi.fn() },
  };
  return {
    tx,
    playlist: { trackCount: 1 },
    editPlaylistTracks: vi.fn(),
    closePlaylistGap: vi.fn(),
    db: { playlist: { updateMany: vi.fn(), findUnique: vi.fn() } },
  };
});
vi.mock('@discord-music/database', async (original) => ({
  ...(await original<object>()),
  editPlaylistTracks: mocks.editPlaylistTracks,
  closePlaylistGap: mocks.closePlaylistGap,
}));
// Changing songs may not touch the database outside the locked edit.
vi.mock('@/lib/db', () => ({ getDb: () => mocks.db }));

import { addTrackToPlaylist, removeTrackFromPlaylist, updatePlaylist } from './playlists';

const track = {
  encoded: 'e',
  identifier: 'i',
  title: 'Song',
  author: 'Artist',
  durationMs: 1000,
  source: 'youtube',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.playlist.trackCount = 1;
  mocks.editPlaylistTracks.mockImplementation(
    (_db, _where, edit: (tx: unknown, playlist: unknown) => Promise<unknown>) =>
      edit(mocks.tx, mocks.playlist),
  );
});

describe('changing the songs of a playlist by hand', () => {
  it('adds through the locked edit, which clears the saved snapshot', async () => {
    mocks.tx.playlistTrack.aggregate.mockResolvedValue({ _max: { position: 4 } });
    mocks.tx.playlistTrack.create.mockResolvedValue({ id: 't' });

    await expect(addTrackToPlaylist('u', 'p', track)).resolves.toEqual({ id: 't' });
    expect(mocks.editPlaylistTracks).toHaveBeenCalledWith(
      expect.anything(),
      { playlistId: 'p', ownerId: 'u' },
      expect.any(Function),
    );
    expect(mocks.tx.playlistTrack.create.mock.calls[0]?.[0]).toMatchObject({
      data: { position: 5 },
    });
  });

  it('refuses a full playlist using the count read under the lock', async () => {
    mocks.playlist.trackCount = 500;
    await expect(addTrackToPlaylist('u', 'p', track)).rejects.toThrow('This playlist is full');
    expect(mocks.tx.playlistTrack.create).not.toHaveBeenCalled();
  });

  it('removes through the locked edit and closes the gap', async () => {
    mocks.tx.playlistTrack.findFirst.mockResolvedValue({ id: 't', position: 2 });

    await removeTrackFromPlaylist('u', 'p', 't');
    expect(mocks.editPlaylistTracks).toHaveBeenCalledOnce();
    expect(mocks.tx.playlistTrack.delete).toHaveBeenCalledWith({ where: { id: 't' } });
    expect(mocks.closePlaylistGap).toHaveBeenCalledWith(mocks.tx, 'p', 2);
  });

  it('says when the song is not in the playlist', async () => {
    mocks.tx.playlistTrack.findFirst.mockResolvedValue(null);
    await expect(removeTrackFromPlaylist('u', 'p', 't')).rejects.toThrow(
      'Track not found in that playlist.',
    );
    expect(mocks.tx.playlistTrack.delete).not.toHaveBeenCalled();
  });
});

describe('renaming a playlist', () => {
  it('says it is gone when it was deleted before being read back', async () => {
    mocks.db.playlist.updateMany.mockResolvedValue({ count: 1 });
    mocks.db.playlist.findUnique.mockResolvedValue(null);
    await expect(updatePlaylist('u', 'p', { name: 'New' })).rejects.toMatchObject({
      statusCode: 404,
      message: 'Playlist not found.',
    });
  });
});
