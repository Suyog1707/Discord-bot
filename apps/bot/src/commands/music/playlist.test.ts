import { describe, expect, it, vi } from 'vitest';

import { TrackQueue } from '../../music/track-queue.js';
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

async function play(
  stored: readonly ReturnType<typeof imported>[],
  queue = new TrackQueue(),
  isPlaying = false,
) {
  const enqueue = vi.fn((tracks: readonly QueuedTrack[]) => {
    const position = queue.add(tracks);
    return Promise.resolve({ position, startedPlayback: !isPlaying });
  });
  const editReply = vi.fn((_reply: { content: string; files?: { attachment: Buffer }[] }) =>
    Promise.resolve(),
  );
  const player = { queue, isPlaying, enqueue };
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
  const reply = editReply.mock.calls[0]?.[0];
  return { queued: enqueue.mock.calls.flatMap(([tracks]) => tracks), enqueue, queue, reply };
}

describe('/playlist play', () => {
  it('queues every song of an imported playlist, in order, without searching first', async () => {
    const stored = Array.from({ length: 408 }, (_unused, index) => imported(index));
    const { queued, reply } = await play(stored);
    expect(queued.map((song) => song.title)).toEqual(stored.map((song) => song.title));
    expect(queued.every((song) => song.encoded === '' && song.source === 'spotify')).toBe(true);
    expect(reply?.content).toContain('**408**');
  });

  it('keeps the audio reference of a song that has one', async () => {
    const { queued } = await play([{ ...imported(1), encoded: 'blob', identifier: 'yt' }]);
    expect(queued[0]).toMatchObject({ encoded: 'blob', identifier: 'yt' });
  });

  const songs = (count: number) => Array.from({ length: count }, (_unused, i) => imported(i));

  it('names the songs that did not fit', async () => {
    const { queued, reply } = await play(songs(3), new TrackQueue(1));
    expect(queued).toHaveLength(1);
    expect(reply?.content).toContain('**2** song(s) were not added');
    expect(reply?.content).toContain('• Song 1 — Artist\n• Song 2 — Artist');
    expect(reply?.files).toBeUndefined();
  });

  it('attaches the full list when it is too long for a message', async () => {
    const { reply } = await play(songs(400), new TrackQueue(100));
    expect(reply?.content.length).toBeLessThan(2000);
    expect(reply?.content).toContain('285 more');
    const file = reply?.files?.[0]?.attachment.toString('utf8') ?? '';
    expect(file.match(/^- Song/gmu)).toHaveLength(300);
  });

  it('adds only the songs that are not in the queue yet', async () => {
    const { queue } = await play(songs(100));
    queue.advance();
    const { queued, reply } = await play(songs(200), queue, true);
    expect(queued.map((song) => song.title)).toEqual(
      songs(200)
        .slice(100)
        .map((song) => song.title),
    );
    expect(queue.size).toBe(200);
    expect(reply?.content).toContain('**100**');
    expect(reply?.content).toContain('100 skipped: already in the queue');
  });

  it('adds nothing when everything is already queued', async () => {
    const { queue } = await play(songs(5));
    queue.advance();
    const { enqueue, reply } = await play(songs(5), queue, true);
    expect(enqueue).not.toHaveBeenCalled();
    expect(reply?.content).toContain('already in the queue');
  });

  it('starts a silent room that already holds every song', async () => {
    const { queue } = await play(songs(5));
    queue.advance();
    const { enqueue } = await play(songs(5), queue, false);
    expect(enqueue).toHaveBeenCalledWith([], {});
    expect(queue.size).toBe(5);
  });

  it('queues a playlist again once it has finished playing', async () => {
    const { queue } = await play(songs(2));
    queue.advance();
    queue.advance();
    queue.advance();
    const { queued } = await play(songs(2), queue);
    expect(queued).toHaveLength(2);
  });
});
