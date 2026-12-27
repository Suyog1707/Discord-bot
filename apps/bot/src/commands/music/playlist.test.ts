import { describe, expect, it, vi } from 'vitest';

import type { QueuedTrack } from '../../music/track.js';
import command from './playlist.js';

vi.mock('../../music/voice-context.js', () => ({
  requireRouter: (client: { router: unknown }) => client.router,
  requireVoiceContext: () => ({ guildId: 'guild', voiceChannelId: 'voice' }),
}));

/** A row as the dashboard's Spotify import stores it: no audio reference. */
function imported(index: number) {
  return {
    encoded: '',
    identifier: `spotify-${String(index)}`,
    title: `Song ${String(index)}`,
    author: 'Artist',
    durationMs: 200_000,
    uri: `https://open.spotify.com/track/${String(index)}`,
    artworkUrl: null,
    source: 'SPOTIFY',
  };
}

async function play(stored: readonly ReturnType<typeof imported>[], queueSize = 0) {
  const enqueue = vi.fn((_tracks: readonly QueuedTrack[]) => Promise.resolve());
  const editReply = vi.fn((_reply: unknown) => Promise.resolve());
  const player = { queue: { size: queueSize }, enqueue };
  const interaction = {
    client: {
      router: { joinRoom: () => Promise.resolve(player) },
      services: {
        playlists: {
          resolve: () => Promise.resolve({ id: 'p', name: 'Liked Songs' }),
          tracks: () => Promise.resolve(stored),
          recordPlay: () => Promise.resolve(),
        },
      },
    },
    guildId: 'guild',
    channelId: 'text',
    user: { id: 'user', username: 'User' },
    options: { getSubcommand: () => 'play', getString: () => 'Liked Songs' },
    editReply,
  };
  await command.execute({ interaction } as never);
  return { queued: enqueue.mock.calls.flatMap(([tracks]) => tracks), editReply };
}

describe('/playlist play', () => {
  it('queues every song of an imported playlist, in order, without searching first', async () => {
    const stored = Array.from({ length: 408 }, (_unused, index) => imported(index));
    const { queued, editReply } = await play(stored);
    expect(queued.map((song) => song.title)).toEqual(stored.map((song) => song.title));
    expect(queued.every((song) => song.encoded === '' && song.source === 'spotify')).toBe(true);
    expect(editReply).toHaveBeenCalledWith(expect.stringContaining('**408**'));
  });

  it('keeps the audio reference of a song that has one', async () => {
    const { queued } = await play([{ ...imported(1), encoded: 'blob', identifier: 'yt' }]);
    expect(queued[0]).toMatchObject({ encoded: 'blob', identifier: 'yt' });
  });

  it('says how many songs did not fit', async () => {
    const { queued, editReply } = await play([imported(1), imported(2), imported(3)], 998);
    expect(queued).toHaveLength(2);
    expect(editReply).toHaveBeenCalledWith(expect.stringContaining('1 did not fit'));
  });
});
