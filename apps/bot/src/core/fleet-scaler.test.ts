import type { BotPresence, ScaleDesired, ScaleState } from '@discord-music/shared';
import type { Logger } from '@discord-music/shared/logger';
import { describe, expect, it, vi } from 'vitest';

import {
  BACKGROUND_LOOKUPS_PER_TICK,
  BOOT_TIMEOUT_MS,
  FleetScaler,
  INVITE_RECHECK_MS,
  isSpareOnTheWay,
  type FleetScalerDeps,
} from './fleet-scaler.js';

const BOTS = ['main', 'player-2', 'player-3', 'player-4', 'player-5'];
const ROSTER = BOTS.map((botId) => ({ botId, clientId: `app-${botId}` }));
const EVERYONE = new Set(ROSTER.map((bot) => bot.clientId));

function bot(botId: string, room?: string): BotPresence {
  return {
    botId,
    clientId: `app-${botId}`,
    role: botId === 'main' ? 'primary' : 'player',
    rooms:
      room === undefined
        ? []
        : [
            {
              guildId: 'A',
              voiceChannelId: room,
              isPlaying: true,
              hasListeners: true,
              stayConnected: false,
              emptySince: null,
            },
          ],
  };
}

const BUSY = [bot('main', '1'), bot('player-2', '2'), bot('player-3', '3')];

function harness(initial: {
  presence: BotPresence[];
  state?: ScaleState;
  listBots?: FleetScalerDeps['listBots'];
  botsInGuild?: FleetScalerDeps['botsInGuild'];
  isMember?: FleetScalerDeps['isMember'];
  recordInvited?: FleetScalerDeps['recordInvited'];
}) {
  let now = 1_000_000;
  let presence = initial.presence;
  let state = initial.state;
  const written: ScaleDesired[] = [];
  const warn = vi.fn();
  const logger = { info: vi.fn(), warn } as unknown as Logger;
  const writeDesired = vi.fn((desired: ScaleDesired, _ttlSeconds: number) => {
    written.push(desired);
    return Promise.resolve();
  });
  const deps: FleetScalerDeps = {
    managed: new Set(['player-4', 'player-5']),
    idleStopAfterMs: 5 * 60_000,
    listBots: initial.listBots ?? (() => Promise.resolve(ROSTER)),
    liveBots: () => Promise.resolve(presence),
    claimedRooms: () => Promise.resolve(new Map()),
    guildIds: () => ['A'],
    botsInGuild: initial.botsInGuild ?? (() => Promise.resolve(EVERYONE)),
    ...(initial.isMember === undefined ? {} : { isMember: initial.isMember }),
    ...(initial.recordInvited === undefined ? {} : { recordInvited: initial.recordInvited }),
    readState: () => Promise.resolve(state),
    writeDesired,
    logger,
    now: () => now,
  };
  return {
    scaler: new FleetScaler(deps),
    written,
    warn,
    writeDesired,
    set: (next: { presence?: BotPresence[]; state?: ScaleState }) => {
      if (next.presence !== undefined) presence = next.presence;
      if (next.state !== undefined) state = next.state;
    },
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function containers(entries: Record<string, 'running' | 'stopped'>): ScaleState {
  return { containers: entries, at: 0 };
}

describe('FleetScaler', () => {
  it('publishes the players that should run, with an expiry', async () => {
    const h = harness({ presence: BUSY });
    await h.scaler.tick();

    expect(h.written.at(-1)?.running).toEqual(['player-4']);
    expect(h.writeDesired).toHaveBeenCalledWith(expect.anything(), 60);
  });

  it('does not ask for a second spare while the first is booting', async () => {
    const h = harness({
      presence: BUSY,
      state: containers({ 'player-4': 'running', 'player-5': 'stopped' }),
    });
    const plan = await h.scaler.tick();
    expect(plan?.start).toEqual([]);
    expect(plan?.running).toEqual(['player-4']);
  });

  it('stops counting a container that never checks in', async () => {
    const h = harness({
      presence: BUSY,
      state: containers({ 'player-4': 'running', 'player-5': 'stopped' }),
    });
    await h.scaler.tick();
    h.advance(BOOT_TIMEOUT_MS);
    await h.scaler.tick();

    expect(h.warn).toHaveBeenCalledWith(
      { botId: 'player-4' },
      'Player container is running but never checked in',
    );
  });

  it('ignores the leftover presence of a container the scaler stopped', async () => {
    // player-4 was stopped a moment ago and its entry has not expired yet.
    const h = harness({
      presence: [...BUSY, bot('player-4')],
      state: containers({ 'player-4': 'stopped', 'player-5': 'stopped' }),
    });
    const plan = await h.scaler.tick();
    expect(plan?.start).toEqual(['player-4']);
  });

  it('after a primary restart, keeps idle players for the grace period', async () => {
    // Nobody remembers whether player-5 just left voice, so it gets the benefit.
    const h = harness({
      presence: [bot('main'), bot('player-2'), bot('player-3'), bot('player-5')],
      state: containers({ 'player-4': 'stopped', 'player-5': 'running' }),
    });
    expect((await h.scaler.tick())?.stop).toEqual([]);

    h.advance(5 * 60_000);
    expect((await h.scaler.tick())?.stop).toEqual(['player-5']);
  });

  it('stops a spare it started that was never used', async () => {
    const h = harness({ presence: BUSY, state: containers({ 'player-4': 'stopped' }) });
    await h.scaler.tick();

    // player-4 boots; meanwhile player-3 frees up and becomes the spare.
    h.set({
      presence: [bot('main', '1'), bot('player-2', '2'), bot('player-3'), bot('player-4')],
      state: containers({ 'player-4': 'running' }),
    });
    expect((await h.scaler.tick())?.stop).toEqual(['player-4']);
  });

  it('shares one run between overlapping calls', async () => {
    const h = harness({ presence: BUSY });
    await Promise.all([h.scaler.tick(), h.scaler.tick(), h.scaler.tick()]);
    expect(h.writeDesired).toHaveBeenCalledTimes(1);
  });

  it('never rejects when a read fails', async () => {
    const h = harness({ presence: BUSY, listBots: () => Promise.reject(new Error('db down')) });
    await expect(h.scaler.tick()).resolves.toBeUndefined();
    expect(h.writeDesired).not.toHaveBeenCalled();
  });
});

describe('FleetScaler finding players added while stopped', () => {
  // The server has recorded only the three always-on bots, and all three are
  // busy in it. player-4 and player-5 are stopped, so neither could record
  // being added.
  const RECORDED = new Set(['app-main', 'app-player-2', 'app-player-3']);
  const STOPPED = containers({ 'player-4': 'stopped', 'player-5': 'stopped' });

  function discovery(member: (clientId: string) => boolean | undefined) {
    const isMember = vi.fn((_guildId: string, clientId: string) =>
      Promise.resolve(member(clientId)),
    );
    const recordInvited = vi.fn((_guildId: string, _clientId: string) => Promise.resolve());
    const h = harness({
      presence: BUSY,
      state: STOPPED,
      botsInGuild: () => Promise.resolve(RECORDED),
      isMember,
      recordInvited,
    });
    return { ...h, isMember, recordInvited };
  }

  it('starts a stopped player that Discord says is in the full server', async () => {
    const h = discovery((clientId) => clientId === 'app-player-4');
    await h.scaler.tick();

    expect(h.written.at(-1)?.running).toEqual(['player-4']);
    expect(h.recordInvited).toHaveBeenCalledWith('A', 'app-player-4');
    expect(h.recordInvited).toHaveBeenCalledTimes(1);
  });

  it('starts nothing when no stopped player is in the server', async () => {
    const h = discovery(() => false);
    await h.scaler.tick();

    expect(h.written.at(-1)?.running).toEqual([]);
    expect(h.recordInvited).not.toHaveBeenCalled();
  });

  it('trusts a "not a member" answer for a while, then asks again', async () => {
    const h = discovery(() => false);
    await h.scaler.tick();
    expect(h.isMember).toHaveBeenCalledTimes(2);

    h.advance(INVITE_RECHECK_MS - 1);
    await h.scaler.tick();
    expect(h.isMember).toHaveBeenCalledTimes(2);

    h.advance(1);
    await h.scaler.tick();
    expect(h.isMember).toHaveBeenCalledTimes(4);
  });

  it('asks again next time when Discord could not answer', async () => {
    const h = discovery(() => undefined);
    await h.scaler.tick();
    await h.scaler.tick();

    expect(h.isMember).toHaveBeenCalledTimes(4);
    expect(h.written.at(-1)?.running).toEqual([]);
  });

  it('records a player in a server that still has a free bot, a few per tick', async () => {
    const h = discovery((clientId) => clientId === 'app-player-5');
    h.set({ presence: [bot('main', '1'), bot('player-2', '2'), bot('player-3')] });
    await h.scaler.tick();

    expect(h.isMember).toHaveBeenCalledTimes(BACKGROUND_LOOKUPS_PER_TICK);
    expect(h.recordInvited).toHaveBeenCalledWith('A', 'app-player-5');
    // Recorded, but player-3 is still free here, so nothing needs to start.
    expect(h.written.at(-1)?.running).toEqual([]);
  });

  it('spreads background lookups over ticks', async () => {
    // Three servers, each missing both stopped players: six lookups in all.
    const isMember = vi.fn(() => Promise.resolve(false));
    const idle = [bot('main', '1'), bot('player-2'), bot('player-3')];
    const scaler = new FleetScaler({
      managed: new Set(['player-4', 'player-5']),
      idleStopAfterMs: 5 * 60_000,
      listBots: () => Promise.resolve(ROSTER),
      liveBots: () => Promise.resolve(idle),
      claimedRooms: () => Promise.resolve(new Map()),
      guildIds: () => ['A', 'B', 'C'],
      botsInGuild: () => Promise.resolve(RECORDED),
      isMember,
      readState: () => Promise.resolve(STOPPED),
      writeDesired: () => Promise.resolve(),
      logger: { info: vi.fn(), warn: vi.fn() } as unknown as Logger,
      now: () => 0,
    });
    await scaler.tick();
    expect(isMember).toHaveBeenCalledTimes(BACKGROUND_LOOKUPS_PER_TICK);
    await scaler.tick();
    await scaler.tick();
    expect(isMember).toHaveBeenCalledTimes(6);
    await scaler.tick();
    expect(isMember).toHaveBeenCalledTimes(6);
  });

  it('does not ask about players the server already recorded', async () => {
    const isMember = vi.fn(() => Promise.resolve(true));
    const h = harness({ presence: BUSY, state: STOPPED, isMember });
    await h.scaler.tick();

    expect(isMember).not.toHaveBeenCalled();
    expect(h.written.at(-1)?.running).toEqual(['player-4']);
  });

  it('treats a failed lookup as no answer', async () => {
    const isMember = vi.fn(() => Promise.reject(new Error('Discord is down')));
    const h = harness({
      presence: BUSY,
      state: STOPPED,
      botsInGuild: () => Promise.resolve(RECORDED),
      isMember,
    });
    await h.scaler.tick();

    expect(h.written.at(-1)?.running).toEqual([]);
    expect(h.warn).not.toHaveBeenCalled();
  });
});

describe('isSpareOnTheWay', () => {
  const base = { roster: ROSTER, invited: EVERYONE, now: 1_000_000 };

  it('is true while a wanted player has not checked in', () => {
    expect(
      isSpareOnTheWay({ ...base, desired: { running: ['player-4'], at: 0 }, presence: BUSY }),
    ).toBe(true);
  });

  it('is false once it has, or when nothing is wanted', () => {
    expect(
      isSpareOnTheWay({
        ...base,
        desired: { running: ['player-4'], at: 0 },
        presence: [...BUSY, bot('player-4')],
      }),
    ).toBe(false);
    expect(isSpareOnTheWay({ ...base, desired: undefined, presence: BUSY })).toBe(false);
  });

  it('is false when this server has not invited the player being started', () => {
    expect(
      isSpareOnTheWay({
        ...base,
        invited: new Set(['app-main']),
        desired: { running: ['player-4'], at: 0 },
        presence: BUSY,
      }),
    ).toBe(false);
  });
});
