import { describe, expect, it } from 'vitest';

import { planScaling, type ScalingInput } from './scaling.js';

import type { BotPresence } from './index.js';

const NOW = 1_000_000;
const FIVE_MIN = 5 * 60_000;
const BOTS = ['main', 'player-2', 'player-3', 'player-4', 'player-5', 'player-6', 'player-7'];
const MANAGED = new Set(['player-4', 'player-5', 'player-6', 'player-7']);
const ROSTER = BOTS.map((botId) => ({ botId, clientId: `app-${botId}` }));
const EVERYONE = new Set(ROSTER.map((bot) => bot.clientId));

/** A live bot, playing in the given rooms as `guildId:channel`. */
function bot(botId: string, ...rooms: string[]): BotPresence {
  return {
    botId,
    clientId: `app-${botId}`,
    role: botId === 'main' ? 'primary' : 'player',
    rooms: rooms.map((room) => {
      const [guildId = '', voiceChannelId = ''] = room.split(':');
      return {
        guildId,
        voiceChannelId,
        isPlaying: true,
        hasListeners: true,
        stayConnected: false,
        emptySince: null,
      };
    }),
  };
}

function plan(overrides: Partial<ScalingInput>) {
  return planScaling({
    roster: ROSTER,
    managed: MANAGED,
    presence: [bot('main'), bot('player-2'), bot('player-3')],
    booting: new Set(),
    claimed: new Set(),
    guilds: new Map([['A', EVERYONE]]),
    lastBusyAt: new Map(),
    now: NOW,
    idleStopAfterMs: FIVE_MIN,
    ...overrides,
  });
}

describe('planScaling', () => {
  it('runs nothing extra while one of the always-on bots is free', () => {
    const result = plan({ presence: [bot('main', 'A:1'), bot('player-2'), bot('player-3')] });
    expect(result).toMatchObject({ running: [], start: [], stop: [] });
  });

  it('starts player-4 once main, player-2 and player-3 are all busy', () => {
    const result = plan({
      presence: [bot('main', 'A:1'), bot('player-2', 'A:2'), bot('player-3', 'A:3')],
    });
    expect(result.start).toEqual(['player-4']);
    expect(result.stop).toEqual([]);
  });

  it('starts player-5 as soon as player-4 takes a room', () => {
    const result = plan({
      presence: [
        bot('main', 'A:1'),
        bot('player-2', 'A:2'),
        bot('player-3', 'A:3'),
        bot('player-4', 'A:4'),
      ],
    });
    expect(result.running).toEqual(['player-4', 'player-5']);
    expect(result.start).toEqual(['player-5']);
  });

  it('does not start a second spare while the first is still booting', () => {
    const result = plan({
      presence: [bot('main', 'A:1'), bot('player-2', 'A:2'), bot('player-3', 'A:3')],
      booting: new Set(['player-4']),
    });
    expect(result).toMatchObject({ running: ['player-4'], start: [], stop: [] });
  });

  it('stops an unused spare at once when the bot before it frees up, which becomes the spare', () => {
    // player-4 just left voice; player-5 was started as its spare and never used.
    const result = plan({
      presence: [
        bot('main', 'A:1'),
        bot('player-2', 'A:2'),
        bot('player-3', 'A:3'),
        bot('player-4'),
        bot('player-5'),
      ],
      lastBusyAt: new Map([['player-4', NOW - 1_000]]),
    });
    expect(result.running).toEqual(['player-4']);
    expect(result.stop).toEqual(['player-5']);
  });

  it('keeps a bot that just left voice for five minutes, then stops it', () => {
    const freed = {
      presence: [bot('main', 'A:1'), bot('player-2'), bot('player-3'), bot('player-4')],
    };
    expect(
      plan({ ...freed, lastBusyAt: new Map([['player-4', NOW - FIVE_MIN + 1]]) }).stop,
    ).toEqual([]);
    expect(plan({ ...freed, lastBusyAt: new Map([['player-4', NOW - FIVE_MIN]]) }).stop).toEqual([
      'player-4',
    ]);
  });

  it('keeps the spare past five minutes while it is the only free bot', () => {
    const result = plan({
      presence: [
        bot('main', 'A:1'),
        bot('player-2', 'A:2'),
        bot('player-3', 'A:3'),
        bot('player-4'),
      ],
      lastBusyAt: new Map([['player-4', NOW - 60 * 60_000]]),
    });
    expect(result).toMatchObject({ running: ['player-4'], stop: [] });
  });

  it('never stops a bot that is playing or joining a room', () => {
    const result = plan({
      presence: [
        bot('main'),
        bot('player-2'),
        bot('player-3'),
        bot('player-4', 'A:4'),
        bot('player-5'),
      ],
      claimed: new Set(['player-5']),
    });
    expect(result.stop).toEqual([]);
    expect(result.running).toEqual(['player-4', 'player-5']);
  });

  it('never touches main, player-2 or player-3', () => {
    const result = plan({
      presence: [bot('main'), bot('player-2'), bot('player-3')],
      guilds: new Map(),
    });
    expect([...result.start, ...result.stop]).toEqual([]);
  });

  it('keeps a spare per server: a bot busy in one server is free in another', () => {
    // The user's example. Server A: main is playing, so its spare is player-2.
    // Server B: nobody is playing, so main is still free there.
    const result = plan({
      presence: [bot('main', 'A:1'), bot('player-2'), bot('player-3')],
      guilds: new Map([
        ['A', EVERYONE],
        ['B', EVERYONE],
      ]),
    });
    expect(result).toMatchObject({ running: [], start: [] });
  });

  it('starts a spare for the one server that has run out', () => {
    const result = plan({
      presence: [bot('main', 'A:1', 'B:1'), bot('player-2', 'A:2'), bot('player-3', 'A:3')],
      guilds: new Map([
        ['A', EVERYONE],
        ['B', EVERYONE],
      ]),
    });
    // Server B still has player-2 and player-3 free; only A needs player-4.
    expect(result.start).toEqual(['player-4']);
  });

  it('only counts bots a server has invited', () => {
    const result = plan({
      presence: [bot('main', 'A:1'), bot('player-2'), bot('player-3')],
      // This server has only main and player-5.
      guilds: new Map([['A', new Set(['app-main', 'app-player-5'])]]),
    });
    expect(result.start).toEqual(['player-5']);
  });

  it('treats a claimed bot as busy everywhere', () => {
    const result = plan({
      presence: [bot('main', 'A:1'), bot('player-2', 'A:2'), bot('player-3')],
      claimed: new Set(['player-3']),
    });
    expect(result.start).toEqual(['player-4']);
  });
});
