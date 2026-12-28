import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { withComponentOwner } from '@discord-music/shared';

import command from './spotify.js';

vi.mock('../../music/voice-context.js', () => ({
  requireRouter: (client: { router: unknown }) => client.router,
  requireVoiceContext: () => ({ guildId: 'guild', voiceChannelId: 'voice' }),
}));

interface Item {
  spotifyId: string;
  name: string;
  owner: string | null;
  trackCount: number | null;
}
const twelve = Array.from({ length: 12 }, (_, i): Item => ({
  spotifyId: `p${String(i)}`,
  name: `Playlist ${String(i)}`,
  owner: 'Owner',
  trackCount: 2,
}));

async function browser(playlists: readonly Item[] = twelve) {
  const collector = new EventEmitter();
  const player = {
    isPlaying: true,
    queue: {
      tracks: [],
      current: null,
      loopMode: 'off',
      capacity: 10,
      size: 0,
      upcoming: [] as unknown[],
      currentIndex: 0,
    },
    enqueue: vi.fn((_tracks: unknown) => Promise.resolve({ position: 7, startedPlayback: false })),
    jumpTo: vi.fn((_index: number) => Promise.resolve()),
  };
  const tracks = [
    {
      title: 'Song',
      artist: 'Artist',
      spotifyId: 'track',
      durationMs: 200_000,
      spotifyUrl: 'https://open.spotify.com/track/track',
    },
  ];
  const client = {
    identity: { label: 'main' },
    logger: { error: vi.fn() },
    router: { joinRoom: vi.fn(() => Promise.resolve(player)) },
    services: {
      spotify: {
        isConfigured: () => true,
        canReadTokens: () => true,
        listPlaylists: () => Promise.resolve(playlists),
        importItem: vi.fn(() =>
          Promise.resolve({
            changed: true,
            status: 'updated',
            name: 'Playlist 0',
            trackCount: 2,
            added: 1,
            removed: 0,
            notRead: 0,
            leftOut: [] as unknown[],
          }),
        ),
        playlistTracks: vi.fn(
          async (
            _user: string,
            _playlist: string,
            _limit: number,
            onPage: (page: unknown[], leftOut: unknown[]) => Promise<void>,
          ) => {
            await onPage(tracks, []);
            return tracks;
          },
        ),
      },
    },
  };
  const interaction = {
    client,
    user: { id: 'user' },
    options: { getSubcommand: () => 'playlists', getString: () => null },
    editReply: vi.fn(() => Promise.resolve({ createMessageComponentCollector: () => collector })),
  };
  await command.execute({ interaction } as never);
  async function click(id: string, deferred = true) {
    const component = {
      customId: withComponentOwner(id, 'main'),
      deferred,
      replied: false,
      values: ['p0'],
      isStringSelectMenu: () => id === 'spl:select',
      isButton: () => id !== 'spl:select',
      deferUpdate: vi.fn(() => {
        component.deferred = true;
        return Promise.resolve();
      }),
      editReply: vi.fn((_payload: unknown) => Promise.resolve(undefined)),
      followUp: vi.fn((_payload: unknown) => Promise.resolve(undefined)),
      update: vi.fn(() => {
        throw new Error('must not acknowledge twice');
      }),
    };
    collector.emit('collect', component);
    await vi.waitFor(() => {
      expect(
        component.editReply.mock.calls.length + component.followUp.mock.calls.length,
      ).toBeGreaterThan(0);
    });
    return component;
  }
  return { click, client, player, interaction };
}

describe('Spotify playlist components', () => {
  it('gives no number of songs for Liked Songs, whose size is not known', async () => {
    const { interaction, click } = await browser([
      { spotifyId: 'p0', name: 'Liked Songs', owner: null, trackCount: null },
      { spotifyId: 'p1', name: 'Road trip', owner: 'Owner', trackCount: 2 },
    ]);
    const shown = JSON.stringify(interaction.editReply.mock.calls);
    expect(shown).toContain('Songs you saved');
    expect(shown).toContain('by Owner · 2 tracks');
    expect(shown).not.toMatch(/null|\b0 tracks/u);
    const detail = JSON.stringify((await click('spl:select')).editReply.mock.calls);
    expect(detail).toContain('Liked Songs');
    expect(detail).not.toContain('Tracks');
  });
  it('edits an already deferred dropdown without acknowledging it again', async () => {
    const { click } = await browser();
    const component = await click('spl:select');
    expect(component.deferUpdate).not.toHaveBeenCalled();
    expect(component.update).not.toHaveBeenCalled();
    expect(component.editReply).toHaveBeenCalledOnce();
  });
  it('acknowledges a gateway dropdown once before editing', async () => {
    const { click } = await browser();
    expect((await click('spl:select', false)).deferUpdate).toHaveBeenCalledOnce();
  });
  it('normalizes owner suffixes when moving to the next page', async () => {
    const { click } = await browser();
    const component = await click('spl:next');
    const payload = component.editReply.mock.calls[0]?.[0] as {
      embeds: { toJSON(): { footer: { text: string } } }[];
    };
    expect(payload.embeds[0]?.toJSON().footer.text).toContain('Page 2/2');
  });
  it('imports/syncs after deferral and labels owner-suffixed sync correctly', async () => {
    const { click, client } = await browser();
    await click('spl:select');
    const component = await click('spl:sync');
    expect(client.services.spotify.importItem).toHaveBeenCalledOnce();
    expect(component.deferUpdate).not.toHaveBeenCalled();
    expect(component.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Synced') }),
    );
  });
  const synced = {
    changed: true,
    status: 'updated',
    name: 'Mix',
    trackCount: 12,
    added: 3,
    removed: 1,
    notRead: 0,
    leftOut: [] as unknown[],
  };
  it.each([
    [
      'a first import',
      { status: 'imported', added: 12, removed: 0 },
      '📥 Imported **Mix** — 12 track(s). Play it with `/playlist play`.',
    ],
    [
      'an update',
      {},
      '📥 Synced **Mix** — 3 added, 1 removed, 12 track(s) now. Play it with `/playlist play`.',
    ],
    [
      'an unchanged playlist',
      { changed: false, status: 'up_to_date', added: 0, removed: 0 },
      '**Mix** is already up to date.',
    ],
    [
      'songs that were not read',
      { changed: false, status: 'up_to_date', added: 0, removed: 0, notRead: 40 },
      '**Mix** is already up to date. 40 more song(s) were not read.',
    ],
  ])('says what changed for %s', async (_case, change, content) => {
    const { click, client } = await browser();
    client.services.spotify.importItem.mockResolvedValueOnce({ ...synced, ...change });
    await click('spl:select');
    const component = await click('spl:import');
    expect(component.followUp).toHaveBeenCalledWith(expect.objectContaining({ content }));
  });
  it('plays an owner-tagged playlist and jumps to its newly queued tracks', async () => {
    const { click, player } = await browser();
    await click('spl:select');
    const component = await click('spl:play');
    expect(component.deferUpdate).not.toHaveBeenCalled();
    // By name only: nothing was searched for before the reply.
    expect(player.enqueue).toHaveBeenCalledWith(
      [expect.objectContaining({ title: 'Song', encoded: '', source: 'spotify' })],
      {},
    );
    expect(player.jumpTo).toHaveBeenCalledExactlyOnceWith(7);
    expect(component.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Playing') }),
    );
  });
  it('starts on the first page and jumps only once for a longer playlist', async () => {
    const { click, client, player } = await browser();
    const song = (id: string) => ({
      title: `Song ${id}`,
      artist: 'Artist',
      spotifyId: id,
      durationMs: 200_000,
      spotifyUrl: `https://open.spotify.com/track/${id}`,
    });
    client.services.spotify.playlistTracks.mockImplementationOnce(
      async (_user, _playlist, _limit, onPage) => {
        await onPage([song('a'), song('b')], []);
        expect(player.jumpTo).toHaveBeenCalledOnce();
        await onPage(
          [song('c'), song('a')],
          [{ title: 'My demo', artist: '', reason: 'A file from your own device' }],
        );
        return [song('a'), song('b'), song('c'), song('a')] as never;
      },
    );
    await click('spl:select');
    const component = await click('spl:play');
    expect(player.enqueue).toHaveBeenCalledTimes(2);
    expect(player.jumpTo).toHaveBeenCalledOnce();
    expect(component.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringMatching(
          /Playing \*\*3\*\*.*1 skipped: already in the queue.*• My demo/su,
        ),
      }),
    );
  });
  it('queues without jumping away from current playback', async () => {
    const { click, player } = await browser();
    await click('spl:select');
    const component = await click('spl:queue');
    expect(player.enqueue).toHaveBeenCalledOnce();
    expect(player.jumpTo).not.toHaveBeenCalled();
    expect(component.followUp).toHaveBeenCalledWith(
      expect.objectContaining({ content: expect.stringContaining('Queued') }),
    );
  });
  it('does not enqueue tracks when the queue is full', async () => {
    const { click, player } = await browser();
    player.queue.size = player.queue.capacity;
    await click('spl:select');
    const component = await click('spl:queue');
    expect(player.enqueue).not.toHaveBeenCalled();
    expect(component.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringMatching(/The queue is full.*• Song — Artist/su),
      }),
    );
  });
  it('logs unexpected failures instead of hiding their cause', async () => {
    const { click, client } = await browser();
    client.services.spotify.importItem.mockRejectedValueOnce(new Error('database unavailable'));
    await click('spl:select');
    const component = await click('spl:import');
    expect(client.logger.error).toHaveBeenCalled();
    expect(component.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('Spotify playlist action failed: An unexpected error'),
      }),
    );
  });
  it('explains an empty or unavailable playlist without enqueueing', async () => {
    const { click, client, player } = await browser();
    client.services.spotify.playlistTracks.mockResolvedValueOnce([]);
    await click('spl:select');
    const component = await click('spl:play');
    expect(player.enqueue).not.toHaveBeenCalled();
    expect(component.followUp).toHaveBeenCalledWith(
      expect.objectContaining({
        content: expect.stringContaining('contains no available music tracks'),
      }),
    );
  });
});
