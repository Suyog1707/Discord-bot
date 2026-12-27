/**
 * `/play`'s `source` option, and the card for a playlist link.
 *
 * SoundCloud search is off by default, so the command must not offer a choice
 * that can only be refused, and its description must name YouTube as the default.
 */
import type * as EnvModule from '../../config/env.js';
import type * as SettingsModule from '../../music/resolution-settings.js';
import type { QueuedTrack } from '../../music/track.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.resetModules();
  vi.doUnmock('../../config/env.js');
  vi.doUnmock('../../music/resolution-settings.js');
  vi.doUnmock('../../music/voice-context.js');
  vi.doUnmock('../../core/routed-interactions.js');
});

/** Load a fresh `/play` with the flag set, since the choices are fixed at build time. */
async function loadPlay(enabled: boolean) {
  vi.resetModules();
  vi.doMock('../../config/env.js', async (importOriginal) => ({
    ...(await importOriginal<typeof EnvModule>()),
    isSoundcloudEnabled: () => enabled,
  }));
  vi.doMock('../../music/resolution-settings.js', async (importOriginal) => ({
    ...(await importOriginal<typeof SettingsModule>()),
    getResolutionSettings: () => ({ order: enabled ? ['youtube', 'soundcloud'] : ['youtube'] }),
  }));
  return (await import('./play.js')).default;
}

function sourceOption(command: Awaited<ReturnType<typeof loadPlay>>) {
  const json = command.data.toJSON();
  const option = json.options?.find((entry) => entry.name === 'source');
  return option as { description: string; choices?: { name: string; value: string }[] } | undefined;
}

describe('/play source option', () => {
  it('excludes SoundCloud when the flag is off', async () => {
    const option = sourceOption(await loadPlay(false));
    expect(option?.choices?.map((choice) => choice.value)).toEqual(['youtube']);
    expect(option?.description).toContain('default: YouTube');
    expect(option?.description).not.toContain('SoundCloud');
  });

  it('includes SoundCloud when the flag is on', async () => {
    const option = sourceOption(await loadPlay(true));
    expect(option?.choices?.map((choice) => choice.value)).toEqual(['youtube', 'soundcloud']);
    expect(option?.description).toBe(
      'Pin playback to one provider (default: YouTube, then SoundCloud)',
    );
  });
});

describe('describeSourceOption', () => {
  it('names the real default order', async () => {
    const { describeSourceOption } = await import('./play.js');
    expect(describeSourceOption(['youtube'])).toBe(
      'Pin playback to one provider (default: YouTube)',
    );
    expect(describeSourceOption(['soundcloud', 'youtube'])).toBe(
      'Pin playback to one provider (default: SoundCloud, then YouTube)',
    );
  });

  it("stays within Discord's 100-character limit", async () => {
    const { describeSourceOption } = await import('./play.js');
    expect(describeSourceOption(['x'.repeat(200)]).length).toBeLessThanOrEqual(100);
  });
});

function track(title: string): QueuedTrack {
  return { title, author: 'Artist', uri: `https://example.test/${title}` } as QueuedTrack;
}

interface Card {
  author?: { name: string };
  description?: string;
  fields?: { name: string }[];
}

/** Run `/play` on a playlist link against a room that already holds `waiting`. */
async function playPlaylist(options: {
  head: string[];
  waiting?: string[];
  /** Songs the background work adds; omit for a playlist with none. */
  rest?: string[];
  restError?: Error;
  capacity?: number;
  next?: boolean;
  /** Songs the source could not use. */
  unplayable?: string[];
  /** The room was silent, and adding to it started playback. */
  silent?: boolean;
  editReply?: (call: number) => Promise<void>;
}) {
  const upcoming = (options.waiting ?? []).map(track);
  const player = {
    isPlaying: options.silent !== true,
    queue: {
      capacity: options.capacity ?? 100,
      loopMode: 'off',
      current: null,
      upcoming,
      get tracks() {
        return upcoming;
      },
      get size() {
        return upcoming.length;
      },
    },
    enqueue: (tracks: QueuedTrack[]) => {
      upcoming.push(...tracks);
      return Promise.resolve({ position: 0, startedPlayback: options.silent === true });
    },
    whenTrackStarts: () => undefined,
  };
  const room = {
    botId: 'bot',
    local: { player, music: { takeResumeNotice: () => null } },
  };

  vi.resetModules();
  vi.doMock('../../core/routed-interactions.js', () => ({ routedReceiptOf: () => undefined }));
  vi.doMock('../../music/voice-context.js', () => ({
    requireMusic: () => ({
      resolve: () =>
        Promise.resolve({
          tracks: options.head.map(track),
          playlistName: 'Mix',
          truncated: true,
          leftOut: (options.unplayable ?? []).map((title) => ({
            title,
            artist: 'Artist',
            reason: 'No match found to play',
          })),
          ...(options.rest === undefined
            ? {}
            : {
                background: {
                  run: async (onTracks: (tracks: QueuedTrack[]) => Promise<void>) => {
                    await onTracks((options.rest ?? []).map(track));
                    if (options.restError !== undefined) throw options.restError;
                    return 0;
                  },
                },
              }),
        }),
    }),
    requireRouter: () => ({
      playerFor: () => player,
      openRoom: () => Promise.resolve(room),
    }),
    requireVoiceContext: () => ({ guildId: 'guild', voiceChannelId: 'voice' }),
  }));
  const command = (await import('./play.js')).default;

  const sent: string[] = [];
  const cards: Card[] = [];
  const editReply = vi.fn(async (message: { embeds: { toJSON: () => Card }[] }) => {
    const call = cards.length;
    cards.push(message.embeds[0]?.toJSON() ?? {});
    sent.push('card');
    await options.editReply?.(call);
  });
  const followUp = vi.fn(() => {
    sent.push('followUp');
    return Promise.resolve();
  });
  const logger = { info: vi.fn(), warn: vi.fn() };
  const interaction = {
    client: { logger },
    user: { id: 'user', username: 'name' },
    member: null,
    guild: null,
    channelId: 'text',
    id: 'interaction',
    options: {
      getString: (name: string) => (name === 'query' ? 'link' : null),
      getBoolean: () => options.next ?? null,
    },
    editReply,
    followUp,
  };
  const done = command.execute({ interaction } as unknown as Parameters<typeof command.execute>[0]);
  return { done, cards, sent, followUp, logger };
}

const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('/play playlist card', () => {
  it('ends by saying every song was already queued', async () => {
    const run = await playPlaylist({ head: ['a'], rest: ['b'], waiting: ['a', 'b'] });
    await run.done;
    await settled();

    expect(run.cards).toHaveLength(2);
    expect(run.cards[0]?.author?.name).toBe('Adding playlist');
    expect(run.cards[0]?.description).toContain('being added');
    expect(run.cards[1]?.author?.name).toBe('Already in the queue');
    expect(run.cards[1]?.description).toBe('**Mix** — every song in it is already in the queue.');
    expect(run.cards[1]?.fields?.map((field) => field.name)).toEqual([
      'Only part of this playlist',
    ]);
    expect(run.followUp).toHaveBeenCalledTimes(1);
  });

  it('ends with the number of new songs queued', async () => {
    const run = await playPlaylist({ head: ['a'], rest: ['b', 'c'], waiting: ['b'] });
    await run.done;
    await settled();

    expect(run.cards[1]?.author?.name).toBe('Queued playlist');
    expect(run.cards[1]?.description).toBe('**Mix** — 2 track(s)');
  });

  it('sends the final state only after the first card', async () => {
    let release = (): void => undefined;
    const run = await playPlaylist({
      head: ['a'],
      rest: ['b'],
      editReply: (call) =>
        call === 0
          ? new Promise<void>((resolve) => {
              release = resolve;
            })
          : Promise.resolve(),
    });
    await settled();
    expect(run.sent).toEqual(['card']);

    release();
    await run.done;
    await settled();
    expect(run.sent).toEqual(['card', 'card', 'followUp']);
  });

  it('says not all songs could be queued when the background work fails', async () => {
    const run = await playPlaylist({ head: ['a'], rest: ['b'], restError: new Error('down') });
    await run.done;
    await settled();

    expect(run.cards[1]?.description).toBe(
      '**Mix** — 2 track(s) queued. Not all of the songs could be queued.',
    );
    expect(run.followUp).toHaveBeenCalledTimes(1);
  });

  it('survives a failing final edit', async () => {
    const run = await playPlaylist({
      head: ['a'],
      rest: ['b'],
      editReply: (call) =>
        call === 0 ? Promise.resolve() : Promise.reject(new Error('expired token')),
    });
    await run.done;
    await settled();

    expect(run.logger.warn).toHaveBeenCalledTimes(1);
    expect(run.followUp).toHaveBeenCalledTimes(1);
  });

  it('counts only queued songs when there is no background work', async () => {
    const run = await playPlaylist({ head: ['a', 'b', 'c'], waiting: ['a'] });
    await run.done;
    await settled();

    expect(run.cards).toHaveLength(1);
    expect(run.cards[0]?.description).toBe('**Mix** — 2 track(s)');
  });

  it('does not claim songs are queued when the queue is full', async () => {
    const run = await playPlaylist({ head: ['a', 'b'], waiting: ['a'], capacity: 1 });
    await run.done;
    await settled();

    expect(run.cards[0]?.author?.name).toBe('Playlist not queued');
    expect(run.cards[0]?.description).toBe(
      '**Mix** — no songs were added because the queue is full.',
    );
  });

  it('says "up next" only for songs that were all queued that way', async () => {
    const whole = await playPlaylist({ head: ['a', 'b'], next: true });
    await whole.done;
    expect(whole.cards[0]?.description).toBe('**Mix** — 2 track(s) (up next)');

    const split = await playPlaylist({ head: ['a'], rest: ['b'], next: true });
    await split.done;
    await settled();
    expect(split.cards[1]?.description).toBe('**Mix** — 2 track(s)');
  });

  it.each([{ rest: undefined }, { rest: ['b'] }])(
    'speaks only of playable songs when some could not be used (background: $rest)',
    async ({ rest }) => {
      const run = await playPlaylist({
        head: ['a'],
        ...(rest === undefined ? {} : { rest }),
        waiting: ['a', 'b'],
        unplayable: ['local file'],
      });
      await run.done;
      await settled();

      expect(run.cards.at(-1)?.description).toBe(
        '**Mix** — every playable song in it is already in the queue.',
      );
    },
  );

  it('does not say the playlist is playing when only a restored queue started', async () => {
    const run = await playPlaylist({ head: ['a'], waiting: ['a'], silent: true });
    await run.done;

    expect(run.cards[0]?.author?.name).toBe('Already in the queue');
  });
});
