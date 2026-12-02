/**
 * A Lavalink that restarts forgets every player. Shoukaku keeps handing the
 * old players out, so each request failed with "Session not found" until
 * somebody used /disconnect. These tests drive a real `MusicManager` and
 * `GuildPlayer` against a fake Shoukaku whose node can restart with a new
 * session id, and pin that rooms are moved onto the new session without
 * counting as a new play.
 */
import type { Client } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { QueuedTrack } from './track.js';

interface FakePlayerLike {
  guildId: string;
  paused: boolean;
  position: number;
  readonly node: unknown;
  readonly playTrack: ReturnType<typeof vi.fn>;
  readonly setPaused: ReturnType<typeof vi.fn>;
  readonly emit: (event: string, payload?: unknown) => void;
  lastPlaySeq: number;
  lastEncoded: string | null;
}

const fake = vi.hoisted(() => {
  const state = {
    /** Sessions Lavalink currently knows, each with the guilds it has players for. */
    sessions: new Map<string, Set<string>>(),
    node: { name: 'main', sessionId: 's1', state: 1 as number, once: () => undefined },
    joined: [] as FakePlayerLike[],
    left: [] as string[],
    handlers: new Map<string, ((...args: unknown[]) => void)[]>(),
    /** Every player created from now on rejects requests, as a broken Lavalink would. */
    failEverything: false,
    joinDelayMs: 0,
    activeJoins: 0,
    maxActiveJoins: 0,
    onLeave: undefined as undefined | (() => void),
  };
  return state;
});

vi.mock('../lib/logger.js', () => {
  const quiet = {
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    child: () => quiet,
  };
  return { getLogger: () => quiet, logger: quiet };
});

vi.mock('shoukaku', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();

  function sessionLost(): Error {
    return Object.assign(
      new Error('Rest request failed with response code: 404 | message: Session not found'),
      { name: 'RestError', status: 404 },
    );
  }

  class FakeLavalinkPlayer {
    paused = false;
    position = 0;
    lastPlaySeq = 0;
    lastEncoded: string | null = null;
    readonly node = fake.node;
    readonly #listeners = new Map<string, ((payload: unknown) => void)[]>();

    constructor(
      readonly guildId: string,
      _node?: unknown,
    ) {
      fake.joined.push(this);
    }

    /** How Lavalink learns where to send audio: this creates the player on the live session. */
    async sendServerUpdate(): Promise<void> {
      fake.activeJoins += 1;
      fake.maxActiveJoins = Math.max(fake.maxActiveJoins, fake.activeJoins);
      try {
        if (fake.joinDelayMs > 0) await new Promise((r) => setTimeout(r, fake.joinDelayMs));
        fake.sessions.get(fake.node.sessionId)?.add(this.guildId);
      } finally {
        fake.activeJoins -= 1;
      }
    }

    /** What Lavalink does: only a player created on the live session answers. */
    #live(): Promise<void> {
      const known = fake.sessions.get(fake.node.sessionId)?.has(this.guildId) === true;
      return fake.failEverything || !known ? Promise.reject(sessionLost()) : Promise.resolve();
    }

    on(event: string, handler: (payload: unknown) => void): this {
      this.#listeners.set(event, [...(this.#listeners.get(event) ?? []), handler]);
      return this;
    }

    once(event: string, handler: (payload: unknown) => void): this {
      return this.on(event, handler);
    }

    removeAllListeners(): this {
      this.#listeners.clear();
      return this;
    }

    emit(event: string, payload?: unknown): void {
      for (const handler of this.#listeners.get(event) ?? []) handler(payload);
    }

    readonly playTrack = vi.fn(async (options: Record<string, unknown>) => {
      await this.#live();
      const request = options as {
        track: { encoded: string; userData: { playSeq: number } };
        paused?: boolean;
        position?: number;
      };
      this.lastEncoded = request.track.encoded;
      this.lastPlaySeq = request.track.userData.playSeq;
      this.paused = request.paused === true;
      this.position = request.position ?? 0;
    });
    readonly stopTrack = vi.fn(async () => {
      await this.#live();
    });
    readonly seekTo = vi.fn(async (positionMs: number) => {
      await this.#live();
      this.position = positionMs;
    });
    readonly setPaused = vi.fn(async (state: boolean) => {
      await this.#live();
      this.paused = state;
    });
    readonly setGlobalVolume = vi.fn(async () => {
      await this.#live();
    });
    readonly clearFilters = vi.fn(async () => {
      await this.#live();
    });
    readonly setFilters = vi.fn(async () => {
      await this.#live();
    });
  }

  class FakeShoukaku {
    readonly nodes = new Map<string, unknown>([['main', fake.node]]);
    readonly connections = new Map<string, unknown>();
    readonly players = new Map<string, unknown>();
    readonly connector = { sendPacket: vi.fn() };
    getIdealNode(): unknown {
      return fake.node;
    }
    on(event: string, handler: (...args: unknown[]) => void): this {
      fake.handlers.set(event, [...(fake.handlers.get(event) ?? []), handler]);
      return this;
    }
    off(): this {
      return this;
    }
    async joinVoiceChannel(options: { guildId: string }): Promise<unknown> {
      const player = new FakeLavalinkPlayer(options.guildId);
      await player.sendServerUpdate();
      this.players.set(options.guildId, player);
      this.connections.set(options.guildId, {
        state: 1,
        serverUpdate: {},
        on: vi.fn(),
        removeAllListeners: vi.fn(),
      });
      return player;
    }
    leaveVoiceChannel(guildId: string): Promise<void> {
      fake.left.push(guildId);
      fake.onLeave?.();
      this.players.delete(guildId);
      this.connections.delete(guildId);
      return Promise.resolve();
    }
  }

  return {
    ...actual,
    Shoukaku: FakeShoukaku,
    Player: FakeLavalinkPlayer,
    Connectors: { DiscordJS: vi.fn() },
  };
});

vi.mock('../config/env.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getEnv: () => ({
      LOG_LEVEL: 'fatal',
      PLAYBACK_PROVIDER_ORDER: 'youtube',
      SOUNDCLOUD_ENABLED: false,
      SPOTIFY_RESOLVE_CONCURRENCY: 3,
    }),
  };
});

const { MusicManager } = await import('./music-manager.js');

/* ------------------------------------------------------------------ fixtures */

function track(id: string): QueuedTrack {
  return {
    encoded: `encoded-${id}`,
    identifier: id,
    title: `Song ${id}`,
    author: 'Artist',
    durationMs: 180_000,
    uri: `https://example.com/${id}`,
    artworkUrl: null,
    isStream: false,
    source: 'youtube',
    requestedById: '123456789012345678',
    requestedByName: 'Tester',
    origin: 'user',
  };
}

interface Rig {
  readonly manager: InstanceType<typeof MusicManager>;
  readonly send: ReturnType<typeof vi.fn>;
  readonly recordHistory: ReturnType<typeof vi.fn>;
}

function rig(): Rig {
  const send = vi.fn(() => Promise.resolve(undefined));
  const recordHistory = vi.fn(() => Promise.resolve(undefined));
  const guilds = new Map<string, unknown>();
  const client = {
    user: { id: 'bot' },
    channels: {
      cache: new Map(),
      fetch: vi.fn(() => Promise.resolve({ isSendable: () => true, send })),
    },
    guilds: { cache: guilds },
  } as unknown as Client;
  const store = new Proxy(
    { recordHistory },
    {
      get: (target, key: string) =>
        key in target ? (target as Record<string, unknown>)[key] : () => Promise.resolve(undefined),
    },
  );
  const manager = new MusicManager({
    client,
    node: { name: 'main', url: 'localhost:2333', auth: 'x', secure: false },
    store: store as never,
    guilds: {
      getSettings: () =>
        Promise.resolve({
          announceNowPlaying: true,
          defaultVolume: 80,
          leaveOnEmptyAfter: 300,
          stayConnected: true,
          autoplayEnabled: false,
          musicChannelId: null,
        }),
    } as never,
    spotify: {} as never,
  });
  return { manager, send, recordHistory };
}

async function joinRoom(manager: InstanceType<typeof MusicManager>, guildId: string) {
  return manager.getOrCreatePlayer({
    guildId,
    voiceChannelId: `voice-${guildId}`,
    textChannelId: `text-${guildId}`,
    shardId: 0,
    resumeSavedQueue: false,
  });
}

/** Lavalink is recreated: a new session that knows no players. */
function restartLavalink(): void {
  fake.node.sessionId = 's2';
  fake.sessions.set('s2', new Set());
}

function emitReady(resumed: boolean): void {
  for (const handler of fake.handlers.get('ready') ?? []) handler('main', resumed, false);
}

/** Let the manager's async rebuild finish. */
async function settle(): Promise<void> {
  await vi.waitFor(
    () => {
      expect(fake.activeJoins).toBe(0);
    },
    { timeout: 2000 },
  );
  await new Promise((r) => setTimeout(r, 30));
}

function startEvent(playSeq: number, identifier: string): unknown {
  return { track: { userData: { playSeq }, info: { identifier } } };
}

/** The titles of every message the room sent. */
function sent(send: ReturnType<typeof vi.fn>): string[] {
  return send.mock.calls.map(([payload]) =>
    typeof payload === 'string' ? payload : JSON.stringify(payload),
  );
}

beforeEach(() => {
  fake.sessions = new Map([['s1', new Set<string>()]]);
  fake.node.sessionId = 's1';
  fake.joined = [];
  fake.left = [];
  fake.handlers = new Map();
  fake.failEverything = false;
  fake.joinDelayMs = 0;
  fake.activeJoins = 0;
  fake.maxActiveJoins = 0;
  fake.onLeave = undefined;
});

afterEach(() => {
  vi.useRealTimers();
});

/* -------------------------------------------------------------------- tests */

describe('rooms after a Lavalink restart (non-resumed ready)', () => {
  it('rebinds an idle room: queue and cursor kept, nothing plays, no history', async () => {
    const { manager, recordHistory } = rig();
    const room = await joinRoom(manager, 'g1');
    room.queue.restore([track('a'), track('b'), track('c')], 1, 'off');
    const before = fake.joined[0];

    restartLavalink();
    emitReady(false);
    await settle();

    expect(fake.joined).toHaveLength(2);
    // Discord's voice connection is untouched: only Lavalink lost the player.
    expect(fake.left).toEqual([]);
    const fresh = fake.joined[1];
    expect(fresh?.playTrack).not.toHaveBeenCalled();
    expect(room.queue.tracks.map((t) => t.identifier)).toEqual(['a', 'b', 'c']);
    expect(room.queue.currentIndex).toBe(1);
    expect(manager.getPlayer('g1')).toBe(room);
    expect(recordHistory).not.toHaveBeenCalled();
    // The next /play works on the new session.
    expect(fresh).not.toBe(before);
    await room.jumpTo(2);
    expect(fresh?.lastEncoded).toBe('encoded-c');
  });

  it('restarts a playing room at its position without a new history row or announcement', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const { manager, recordHistory, send } = rig();
    const room = await joinRoom(manager, 'g1');
    await room.enqueue([track('a'), track('b')]);
    const old = fake.joined[0];
    expect(old).toBeDefined();
    if (old === undefined) return;
    old.emit('start', startEvent(old.lastPlaySeq, 'a'));
    old.position = 42_000;
    old.emit('update', {});
    await vi.advanceTimersByTimeAsync(3_000);
    const announcedBefore = sent(send).length;
    expect(announcedBefore).toBe(1);

    restartLavalink();
    emitReady(false);
    await vi.advanceTimersByTimeAsync(200);

    const fresh = fake.joined[1];
    expect(fresh?.playTrack).toHaveBeenCalledTimes(1);
    expect(fresh?.lastEncoded).toBe('encoded-a');
    expect(fresh?.playTrack.mock.calls[0]?.[0]).toMatchObject({ position: 42_000 });
    expect(room.isPlaying).toBe(true);
    expect(room.queue.currentIndex).toBe(0);

    // Lavalink confirms the restarted play.
    fresh?.emit('start', startEvent(fresh.lastPlaySeq, 'a'));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sent(send)).toHaveLength(announcedBefore);
    // The continuation is not a second play and not a replaced one.
    expect(recordHistory).not.toHaveBeenCalled();
  });

  it('keeps a paused room paused', async () => {
    const { manager } = rig();
    const room = await joinRoom(manager, 'g1');
    await room.enqueue([track('a')]);
    const old = fake.joined[0];
    if (old === undefined) return;
    old.emit('start', startEvent(old.lastPlaySeq, 'a'));
    old.paused = true;

    restartLavalink();
    emitReady(false);
    await settle();

    expect(fake.joined[1]?.playTrack.mock.calls[0]?.[0]).toMatchObject({ paused: true });
  });

  it('does nothing on a resumed ready', async () => {
    const { manager } = rig();
    const room = await joinRoom(manager, 'g1');
    await room.enqueue([track('a')]);

    emitReady(true);
    await settle();

    expect(fake.joined).toHaveLength(1);
    expect(fake.left).toEqual([]);
  });

  it('rebuilds each room once for two ready events, a few at a time', async () => {
    const { manager } = rig();
    const guildIds = ['g1', 'g2', 'g3', 'g4', 'g5', 'g6', 'g7'];
    for (const id of guildIds) await joinRoom(manager, id);
    fake.joinDelayMs = 15;
    fake.maxActiveJoins = 0;

    restartLavalink();
    emitReady(false);
    emitReady(false);
    await vi.waitFor(() => {
      expect(fake.joined).toHaveLength(guildIds.length * 2);
    });
    await new Promise((r) => setTimeout(r, 100));

    expect(fake.joined).toHaveLength(guildIds.length * 2);
    for (const id of guildIds) {
      expect(fake.joined.filter((p) => p.guildId === id)).toHaveLength(2);
    }
    expect(fake.maxActiveJoins).toBeLessThanOrEqual(3);
  });
});

describe('"Session not found" from a request', () => {
  it('rebuilds once and plays the same track instead of skipping it', async () => {
    const { manager, send } = rig();
    const room = await joinRoom(manager, 'g1');
    // Lavalink restarted and the ready was missed: the player is stale.
    restartLavalink();

    await room.enqueue([track('a'), track('b')]);

    expect(fake.joined).toHaveLength(2);
    expect(fake.joined[1]?.lastEncoded).toBe('encoded-a');
    expect(room.queue.current?.identifier).toBe('a');
    expect(sent(send).some((message) => message.includes('Could not play'))).toBe(false);
  });

  it('falls back to the old failure when the rebuilt session fails too, without looping', async () => {
    const { manager, send } = rig();
    const room = await joinRoom(manager, 'g1');
    restartLavalink();
    fake.failEverything = true;

    await room.enqueue([track('a'), track('b')]);

    // One rebuild for the whole queue; the later track does not rebuild again.
    expect(fake.joined).toHaveLength(2);
    expect(sent(send).filter((message) => message.includes('Could not play'))).toHaveLength(2);
  });

  it('retries a control such as pause on the rebuilt session', async () => {
    const { manager } = rig();
    const room = await joinRoom(manager, 'g1');
    restartLavalink();

    await room.pause();

    expect(fake.joined).toHaveLength(2);
    expect(fake.joined[1]?.setPaused).toHaveBeenCalledWith(true);
  });
});

describe('voice and stop/skip/pause around a rebuild', () => {
  it('keeps the voice connection and never leaves Discord voice', async () => {
    const { manager } = rig();
    await joinRoom(manager, 'g1');
    const connection = manager.shoukaku.connections.get('g1');

    restartLavalink();
    emitReady(false);
    await settle();

    expect(fake.left).toEqual([]);
    expect(manager.shoukaku.connections.get('g1')).toBe(connection);
    expect(manager.isRebuildingSession('g1')).toBe(false);
  });

  it('marks the room as rebuilding while the fallback leaves voice', async () => {
    const { manager } = rig();
    const room = await joinRoom(manager, 'g1');
    manager.shoukaku.connections.delete('g1');
    const duringLeave: boolean[] = [];
    fake.onLeave = () => duringLeave.push(manager.isRebuildingSession('g1'));

    restartLavalink();
    emitReady(false);
    await settle();

    expect(fake.left).toEqual(['g1']);
    expect(duringLeave).toEqual([true]);
    expect(manager.getPlayer('g1')).toBe(room);
    expect(manager.isRebuildingSession('g1')).toBe(false);
  });

  it('settles /stop on a stale room so the next /play starts', async () => {
    const { manager } = rig();
    const room = await joinRoom(manager, 'g1');
    await room.enqueue([track('a')]);
    const old = fake.joined[0];
    old?.emit('start', startEvent(old.lastPlaySeq, 'a'));
    restartLavalink();

    await room.stop();

    expect(room.isPlaying).toBe(false);
    await room.enqueue([track('b')]);
    expect(fake.joined[1]?.lastEncoded).toBe('encoded-b');
    expect(room.isPlaying).toBe(true);
  });

  it('skips on a stale room without restarting the skipped track', async () => {
    const { manager } = rig();
    const room = await joinRoom(manager, 'g1');
    await room.enqueue([track('a'), track('b')]);
    const old = fake.joined[0];
    old?.emit('start', startEvent(old.lastPlaySeq, 'a'));
    restartLavalink();

    await room.skip();
    await vi.waitFor(() => {
      expect(fake.joined[1]?.lastEncoded).toBe('encoded-b');
    });

    expect(room.queue.current?.identifier).toBe('b');
    expect(fake.joined[1]?.playTrack).toHaveBeenCalledTimes(1);
  });

  it('pauses on a stale room by restarting the track paused', async () => {
    const { manager } = rig();
    const room = await joinRoom(manager, 'g1');
    await room.enqueue([track('a')]);
    const old = fake.joined[0];
    old?.emit('start', startEvent(old.lastPlaySeq, 'a'));
    restartLavalink();

    await room.pause();

    expect(fake.joined[1]?.playTrack.mock.calls[0]?.[0]).toMatchObject({ paused: true });
    expect(fake.joined[1]?.paused).toBe(true);
  });

  it('releases the fresh player when the room is torn down mid-rebuild', async () => {
    const { manager } = rig();
    await joinRoom(manager, 'g1');
    fake.joinDelayMs = 250;

    restartLavalink();
    emitReady(false);
    // The room is destroyed while the rebuild's server update is in flight.
    await vi.waitFor(() => {
      expect(fake.activeJoins).toBe(1);
    });
    await manager.destroyPlayer('g1');
    const leftByTeardown = fake.left.length;
    await settle();

    expect(fake.left.length).toBeGreaterThan(leftByTeardown);
    expect(manager.getPlayer('g1')).toBeUndefined();
  });
});
