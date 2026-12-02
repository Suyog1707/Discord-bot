/**
 * The bot's own "left the channel" voice state means a kick, unless the music
 * engine is moving the room onto a new Lavalink session: that rebuild may
 * leave voice itself, and destroying the room then would lose it.
 */
import { describe, expect, it, vi } from 'vitest';

import type { BotClient } from '../core/bot-client.js';
import type { Logger } from '../lib/logger.js';

import voiceStateUpdate from './voice-state-update.js';

const logger = {
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
} as unknown as Logger;

function run(rebuilding: boolean): ReturnType<typeof vi.fn> {
  const destroyPlayer = vi.fn(() => Promise.resolve());
  const client = {
    user: { id: 'bot' },
    music: {
      getPlayer: () => ({ voiceChannelId: 'voice-1', onOccupancyChange: vi.fn() }),
      isRebuildingSession: () => rebuilding,
      destroyPlayer,
    },
  } as unknown as BotClient;
  const state = { id: 'bot', channelId: null, guild: { id: 'g1', channels: { cache: new Map() } } };
  void (voiceStateUpdate.execute as (...args: unknown[]) => Promise<void>)(
    { client, logger },
    state,
    state,
  );
  return destroyPlayer;
}

describe('voice-state-update: bot left voice', () => {
  it('destroys the room when it was kicked', () => {
    expect(run(false)).toHaveBeenCalledWith('g1');
  });

  it('keeps the room while a session rebuild is leaving voice', () => {
    expect(run(true)).not.toHaveBeenCalled();
  });
});
