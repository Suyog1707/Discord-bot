import { Constants } from 'shoukaku';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CipherWarmup,
  NODE_READY_DELAY_MS,
  WARMUP_GUILD_ID,
  WARMUP_HOLD_MS,
  type CipherWarmupOptions,
  type WarmupNode,
} from './cipher-warmup.js';

const IDENTIFIER = 'https://www.youtube.com/watch?v=abc';
const NODE = 'main';

type Listener = (...args: never[]) => void;

function makeHarness(overrides: Partial<CipherWarmupOptions> = {}) {
  const listeners = new Map<string, Set<Listener>>();
  const on = vi.fn((event: string, fn: Listener) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    listeners.get(event)?.add(fn);
  });
  const off = vi.fn((event: string, fn: Listener) => {
    listeners.get(event)?.delete(fn);
  });
  const rest = {
    resolve: vi.fn(() =>
      Promise.resolve<{ loadType?: string; data?: unknown }>({
        loadType: 'track',
        data: { encoded: 'ENC' },
      }),
    ),
    updatePlayer: vi.fn(() => Promise.resolve(undefined)),
    destroyPlayer: vi.fn(() => Promise.resolve(undefined)),
  };
  const node: WarmupNode = { state: Constants.State.CONNECTED, rest };
  const nodes = new Map<string, WarmupNode>([[NODE, node]]);
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const warmup = new CipherWarmup({
    shoukaku: { on, off, nodes },
    nodeName: NODE,
    identifier: IDENTIFIER,
    intervalMs: 0,
    logger,
    ...overrides,
  });
  const emit = (event: string, ...args: unknown[]) => {
    for (const fn of [...(listeners.get(event) ?? [])]) (fn as (...a: unknown[]) => void)(...args);
  };
  return { warmup, rest, node, nodes, logger, emit, listeners };
}

const trackException = (guildId: string) => ({
  op: 'event',
  type: 'TrackExceptionEvent',
  guildId,
  exception: { message: 'boom', severity: 'common', cause: 'x' },
});

describe('CipherWarmup', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('uses a guild id that can never be a real guild', () => {
    expect(WARMUP_GUILD_ID).toBe('1');
    expect(BigInt(WARMUP_GUILD_ID) >> 22n).toBe(0n);
  });

  it('warms once after node-ready and destroys the player after the hold', async () => {
    const h = makeHarness();
    h.warmup.start();
    h.emit('ready', NODE, false, false);

    await vi.advanceTimersByTimeAsync(NODE_READY_DELAY_MS);
    expect(h.rest.resolve).toHaveBeenCalledTimes(1);
    expect(h.rest.resolve).toHaveBeenCalledWith(IDENTIFIER);
    expect(h.rest.updatePlayer).toHaveBeenCalledWith({
      guildId: '1',
      noReplace: false,
      playerOptions: { track: { encoded: 'ENC' } },
    });
    expect(h.rest.destroyPlayer).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(WARMUP_HOLD_MS);
    expect(h.rest.destroyPlayer).toHaveBeenCalledWith('1');
    expect(h.logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'node-ready', outcome: 'held' }),
      'YouTube cipher warm-up finished',
    );
  });

  it('skips when Lavalink resumed its session', async () => {
    const h = makeHarness();
    h.warmup.start();
    h.emit('ready', NODE, true, true);
    await vi.advanceTimersByTimeAsync(NODE_READY_DELAY_MS + 1);
    expect(h.rest.resolve).not.toHaveBeenCalled();
  });

  it('ignores other nodes', async () => {
    const h = makeHarness();
    h.warmup.start();
    h.emit('ready', 'other', false, false);
    await vi.advanceTimersByTimeAsync(NODE_READY_DELAY_MS + 1);
    expect(h.rest.resolve).not.toHaveBeenCalled();
  });

  it('debounces quick successive ready events', async () => {
    const h = makeHarness();
    h.warmup.start();
    h.emit('ready', NODE, false, false);
    h.emit('ready', NODE, false, false);
    await vi.advanceTimersByTimeAsync(NODE_READY_DELAY_MS + WARMUP_HOLD_MS);
    expect(h.rest.resolve).toHaveBeenCalledTimes(1);
  });

  it('never runs concurrently', async () => {
    const h = makeHarness();
    const first = h.warmup.run('periodic');
    await vi.advanceTimersByTimeAsync(10);
    await h.warmup.run('node-ready');
    expect(h.rest.resolve).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(WARMUP_HOLD_MS);
    await first;
    expect(h.rest.destroyPlayer).toHaveBeenCalledTimes(1);
  });

  it('holds for exactly the bounded window', async () => {
    const h = makeHarness();
    const p = h.warmup.run('periodic');
    await vi.advanceTimersByTimeAsync(WARMUP_HOLD_MS - 1);
    expect(h.rest.destroyPlayer).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await p;
    expect(h.rest.destroyPlayer).toHaveBeenCalledWith('1');
  });

  it('finishes early on a TrackExceptionEvent for its guild only', async () => {
    const h = makeHarness();
    const p = h.warmup.run('periodic');
    await vi.advanceTimersByTimeAsync(10);

    h.emit('raw', NODE, trackException('999'));
    await vi.advanceTimersByTimeAsync(10);
    expect(h.rest.destroyPlayer).not.toHaveBeenCalled();

    h.emit('raw', NODE, trackException(WARMUP_GUILD_ID));
    await p;
    expect(h.rest.destroyPlayer).toHaveBeenCalledWith('1');
    expect(h.logger.info).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'track-exception' }),
      'YouTube cipher warm-up finished',
    );
  });

  it('finishes early on end and stuck events', async () => {
    for (const [type, outcome] of [
      ['TrackEndEvent', 'track-end'],
      ['TrackStuckEvent', 'track-stuck'],
    ] as const) {
      const h = makeHarness();
      const p = h.warmup.run('periodic');
      await vi.advanceTimersByTimeAsync(10);
      h.emit('raw', NODE, { op: 'event', type, guildId: '1' });
      await p;
      expect(h.logger.info).toHaveBeenCalledWith(
        expect.objectContaining({ outcome }),
        'YouTube cipher warm-up finished',
      );
    }
  });

  it('removes its raw listener after each run', async () => {
    const h = makeHarness();
    const p = h.warmup.run('periodic');
    await vi.advanceTimersByTimeAsync(WARMUP_HOLD_MS);
    await p;
    expect(h.listeners.get('raw')?.size ?? 0).toBe(0);
  });

  it('still destroys the player when updatePlayer rejects', async () => {
    const h = makeHarness();
    h.rest.updatePlayer.mockRejectedValueOnce(new Error('nope'));
    await h.warmup.run('periodic');
    expect(h.rest.destroyPlayer).toHaveBeenCalledWith('1');
    expect(h.logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'periodic' }),
      'YouTube cipher warm-up failed',
    );
  });

  it('resolves even when destroyPlayer rejects', async () => {
    const h = makeHarness();
    h.rest.destroyPlayer.mockRejectedValueOnce(new Error('gone'));
    const p = h.warmup.run('periodic');
    await vi.advanceTimersByTimeAsync(WARMUP_HOLD_MS);
    await expect(p).resolves.toBeUndefined();
  });

  it('does not throw or destroy when resolve rejects', async () => {
    const h = makeHarness();
    h.rest.resolve.mockRejectedValueOnce(new Error('down'));
    await expect(h.warmup.run('periodic')).resolves.toBeUndefined();
    expect(h.rest.destroyPlayer).not.toHaveBeenCalled();
  });

  it('does not start a player for empty or error loads', async () => {
    for (const loadType of ['empty', 'error']) {
      const h = makeHarness();
      h.rest.resolve.mockResolvedValueOnce({ loadType, data: {} });
      await h.warmup.run('periodic');
      expect(h.rest.updatePlayer).not.toHaveBeenCalled();
      expect(h.rest.destroyPlayer).not.toHaveBeenCalled();
      expect(h.logger.warn).toHaveBeenCalledWith(
        expect.objectContaining({ loadType }),
        'YouTube cipher warm-up could not load its track',
      );
    }
  });

  it('takes the first track of a search result', async () => {
    const h = makeHarness();
    h.rest.resolve.mockResolvedValueOnce({ loadType: 'search', data: [{ encoded: 'S1' }] });
    const p = h.warmup.run('periodic');
    await vi.advanceTimersByTimeAsync(WARMUP_HOLD_MS);
    await p;
    expect(h.rest.updatePlayer).toHaveBeenCalledWith(
      expect.objectContaining({ playerOptions: { track: { encoded: 'S1' } } }),
    );
  });

  it('does nothing when the node is missing or not connected', async () => {
    const h = makeHarness();
    h.node.state = Constants.State.DISCONNECTED;
    await h.warmup.run('periodic');
    h.nodes.delete(NODE);
    await h.warmup.run('periodic');
    expect(h.rest.resolve).not.toHaveBeenCalled();
  });

  it('runs periodically only when an interval is set', async () => {
    const h = makeHarness({ intervalMs: 60_000 });
    h.warmup.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.rest.resolve).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(WARMUP_HOLD_MS);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.rest.resolve).toHaveBeenCalledTimes(2);
    h.warmup.stop();

    const none = makeHarness({ intervalMs: 0 });
    none.warmup.start();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(none.rest.resolve).not.toHaveBeenCalled();
  });

  it('stop() clears timers, the ready listener and later triggers', async () => {
    const h = makeHarness({ intervalMs: 60_000 });
    h.warmup.start();
    h.emit('ready', NODE, false, false);
    h.warmup.stop();
    h.warmup.stop();
    expect(h.listeners.get('ready')?.size ?? 0).toBe(0);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await h.warmup.run('periodic');
    expect(h.rest.resolve).not.toHaveBeenCalled();
  });

  it('skips a scsearch: identifier while SoundCloud is disabled, logging once', async () => {
    const h = makeHarness({ identifier: 'scsearch:foo' });
    await h.warmup.run('node-ready');
    await h.warmup.run('periodic');
    expect(h.rest.resolve).not.toHaveBeenCalled();
    expect(h.logger.warn).toHaveBeenCalledTimes(1);
  });

  it('allows a scsearch: identifier when SoundCloud is enabled', async () => {
    const h = makeHarness({ identifier: 'scsearch:foo', soundcloudEnabled: true });
    const run = h.warmup.run('node-ready');
    await vi.advanceTimersByTimeAsync(WARMUP_HOLD_MS);
    await run;
    expect(h.rest.resolve).toHaveBeenCalledWith('scsearch:foo');
  });
});
