/**
 * GuildPlayer: the autoplay refill machinery, and the playback controls it
 * must not disturb.
 *
 * Everything here runs against a fake Shoukaku `Player` and a fake
 * `QueueStore`, because the behaviour under test is entirely about WHEN the
 * player asks for more music and WHICH track it hands to Lavalink next — never
 * about the wire protocol. The two paths that matter are deliberately kept
 * apart: the low-water refill runs from the 'start' event while music is
 * playing, and the drain path runs from 'end' once the queue has actually run
 * out. Tests for the drain path therefore never emit 'start', or the refill
 * would top the queue up and the drain would never happen.
 */
import type { Client } from 'discord.js';
import type { Player } from 'shoukaku';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GuildPlayer } from './guild-player.js';
import type { QueueStore } from './queue-store.js';
import type { QueuedTrack, TrackOrigin } from './track.js';

const warn = vi.hoisted(() => vi.fn());
const info = vi.hoisted(() => vi.fn());
vi.mock('../lib/logger.js', () => {
  const fake = { warn, info, debug: vi.fn(), error: vi.fn(), child: () => fake };
  return { getLogger: () => fake, logger: fake };
});

/** Every fixture track claims the same runtime, so shortfalls are comparable. */
const TRACK_MS = 180_000;

/* ------------------------------------------------------------------ fixtures */

function track(id: string, title: string, origin: TrackOrigin = 'user'): QueuedTrack {
  const autoplay = origin === 'autoplay';
  return {
    encoded: `encoded-${id}`,
    identifier: id,
    title,
    author: 'Artist',
    durationMs: TRACK_MS,
    uri: `https://example.com/${id}`,
    artworkUrl: null,
    isStream: false,
    source: 'youtube',
    requestedById: autoplay ? '0' : '123456789012345678',
    requestedByName: autoplay ? 'Autoplay' : 'Tester',
    origin,
  };
}

/** An autoplay-originated pick — `TrackQueue.add` treats these as radio. */
function pick(id: string): QueuedTrack {
  return track(id, `Pick ${id}`, 'autoplay');
}

/** `count` distinct picks, as a generator would return them. */
function picks(count: number, prefix = 'auto'): readonly QueuedTrack[] {
  return Array.from({ length: count }, (_unused, index) => pick(`${prefix}-${String(index)}`));
}

/* --------------------------------------------------------------- fake player */

type Handler = (payload: never) => void;

interface PlayPayload {
  readonly track: { readonly encoded: string; readonly userData?: { readonly playSeq: number } };
  readonly volume: number;
  /** Where to start, in ms. Only the restart restore sends it. */
  readonly position?: number;
}

interface FakePlayer {
  position: number;
  /** Whether Lavalink's `start` has been emitted since the last `playTrack`. */
  startedSincePlay: boolean;
  /**
   * Emit `start` without waking the low-water refill: the drain-path tests
   * need a play that really started but never topped the queue up.
   *
   * It toggles occupancy, which clears a pending autoplay retry timer and
   * resets `#emptySince`; do not use it where a retry timer matters.
   */
  startQuietly: () => void;
  paused: boolean;
  readonly node: {
    readonly name: string;
    readonly rest: {
      readonly getPlayer: ReturnType<typeof vi.fn<(guildId: string) => Promise<unknown>>>;
    };
  };
  track: string | null;
  readonly on: (event: string, handler: Handler) => FakePlayer;
  readonly once: (event: string, handler: Handler) => FakePlayer;
  readonly removeAllListeners: () => FakePlayer;
  readonly emit: (event: string, payload?: unknown) => void;
  readonly playTrack: ReturnType<typeof vi.fn<(options: PlayPayload) => Promise<void>>>;
  readonly stopTrack: ReturnType<typeof vi.fn<() => Promise<void>>>;
  readonly seekTo: ReturnType<typeof vi.fn<(positionMs: number) => Promise<void>>>;
  readonly setPaused: ReturnType<typeof vi.fn<(state: boolean) => Promise<void>>>;
  readonly setGlobalVolume: ReturnType<typeof vi.fn<(volume: number) => Promise<void>>>;
  readonly clearFilters: ReturnType<typeof vi.fn<() => Promise<void>>>;
  readonly setFilters: ReturnType<typeof vi.fn<(filters: unknown) => Promise<void>>>;
}

function fakePlayer(): FakePlayer {
  const listeners = new Map<string, Handler[]>();
  const once = new Set<Handler>();

  const emit = (event: string, payload?: unknown): void => {
    if (event === 'start') player.startedSincePlay = true;
    for (const handler of [...(listeners.get(event) ?? [])]) {
      if (once.has(handler)) {
        once.delete(handler);
        listeners.set(
          event,
          (listeners.get(event) ?? []).filter((other) => other !== handler),
        );
      }
      (handler as (value: unknown) => void)(payload);
    }
  };

  const add = (event: string, handler: Handler): void => {
    listeners.set(event, [...(listeners.get(event) ?? []), handler]);
  };

  const player: FakePlayer = {
    position: 0,
    startedSincePlay: false,
    startQuietly: () => undefined,
    paused: false,
    node: {
      name: 'test',
      rest: { getPlayer: vi.fn((_guildId: string) => Promise.resolve(undefined)) },
    },
    track: null,
    on: (event, handler) => {
      add(event, handler);
      return player;
    },
    once: (event, handler) => {
      once.add(handler);
      add(event, handler);
      return player;
    },
    removeAllListeners: () => {
      listeners.clear();
      once.clear();
      return player;
    },
    emit,
    playTrack: vi.fn((_options: PlayPayload) => {
      player.startedSincePlay = false;
      return Promise.resolve();
    }),
    // Lavalink answers a stop with an end event; it never arrives in the same
    // tick, which is exactly why `skip()` cannot see the advance it caused.
    stopTrack: vi.fn(() => {
      // Captured now, not when the microtask runs: the end names the track
      // that was stopped, exactly as Lavalink reports it.
      const stopped = lastPlayed(player);
      // Nothing playing, nothing to end.
      if (player.playTrack.mock.calls.length === 0) return Promise.resolve();
      queueMicrotask(() => {
        emit('end', { reason: 'stopped', track: stopped });
      });
      return Promise.resolve();
    }),
    seekTo: vi.fn((_positionMs: number) => Promise.resolve()),
    setPaused: vi.fn((state: boolean) => {
      player.paused = state;
      return Promise.resolve();
    }),
    setGlobalVolume: vi.fn((_volume: number) => Promise.resolve()),
    clearFilters: vi.fn(() => Promise.resolve()),
    setFilters: vi.fn((_filters: unknown) => Promise.resolve()),
  };

  return player;
}

/** The encoded blobs handed to Lavalink, in order. */
function played(player: FakePlayer): readonly string[] {
  return player.playTrack.mock.calls.map(([options]) => options.track.encoded);
}

/* -------------------------------------------------------------------- harness */

type AutoplayRequest = (guildId: string, count: number) => Promise<readonly QueuedTrack[]>;

const noPicks: AutoplayRequest = () => Promise.resolve([]);

interface HarnessOptions {
  readonly autoplayEnabled?: boolean;
  readonly lowWaterMark?: number;
  readonly targetQueueSize?: number;
  readonly autoplay?: AutoplayRequest;
  readonly announce?: boolean;
  readonly stayConnected?: boolean;
  readonly onTrackStarted?: (guildId: string, track: QueuedTrack) => void;
  readonly onEvent?: (type: string, snapshot: unknown) => void;
  readonly onFindAlternative?: (
    failed: QueuedTrack,
    source: QueuedTrack['source'],
  ) => Promise<QueuedTrack | null>;
  readonly onResolvePending?: (track: QueuedTrack) => Promise<QueuedTrack | null>;
}

interface Harness {
  readonly gp: GuildPlayer;
  readonly player: FakePlayer;
  readonly autoplay: ReturnType<typeof vi.fn<AutoplayRequest>>;
  readonly fetchChannel: ReturnType<typeof vi.fn<(id: string) => Promise<null>>>;
  readonly store: {
    readonly scheduleSave: ReturnType<typeof vi.fn>;
    readonly flush: ReturnType<typeof vi.fn>;
    readonly recordHistory: ReturnType<typeof vi.fn>;
  };
  readonly selfDestruct: ReturnType<typeof vi.fn>;
}

function harness(options: HarnessOptions = {}): Harness {
  const player = fakePlayer();
  const fetchChannel = vi.fn((_id: string) => Promise.resolve(null));
  const client = {
    channels: { fetch: fetchChannel },
    user: { id: 'bot' },
  } as unknown as Client;
  const store = {
    scheduleSave: vi.fn(),
    flush: vi.fn(() => Promise.resolve(undefined)),
    recordHistory: vi.fn(() => Promise.resolve(undefined)),
  };
  const autoplay = vi.fn<AutoplayRequest>(options.autoplay ?? noPicks);
  const selfDestruct = vi.fn(() => Promise.resolve(undefined));

  const gp = new GuildPlayer({
    guildId: 'guild-1',
    voiceChannelId: 'voice-1',
    textChannelId: 'text-1',
    player: player as unknown as Player,
    client,
    store: store as unknown as QueueStore,
    // Announcements poll for cross-platform links on a real timer; the queue
    // behaviour under test is unaffected by them, so they stay off.
    announce: options.announce ?? false,
    initialVolume: 100,
    // Long enough that the idle timer never fires inside a test.
    idleTimeoutSeconds: 300,
    stayConnected: options.stayConnected ?? false,
    autoplayEnabled: options.autoplayEnabled ?? false,
    autoplayLowWaterMark: options.lowWaterMark ?? 2,
    autoplayTargetQueueSize: options.targetQueueSize ?? 4,
    onSelfDestruct: selfDestruct,
    onAutoplayRequest: autoplay,
    ...(options.onTrackStarted === undefined ? {} : { onTrackStarted: options.onTrackStarted }),
    ...(options.onEvent === undefined ? {} : { onEvent: options.onEvent }),
    ...(options.onFindAlternative === undefined
      ? {}
      : { onFindAlternative: options.onFindAlternative }),
    ...(options.onResolvePending === undefined
      ? {}
      : { onResolvePending: options.onResolvePending }),
  });

  player.startQuietly = () => {
    // With the room "empty" and the player paused, the occupancy handling does
    // nothing and the low-water refill declines; undone before it can matter.
    const present = gp.hasListeners;
    player.paused = true;
    gp.onOccupancyChange(false);
    player.emit('start', {});
    gp.onOccupancyChange(present);
    player.paused = false;
  };
  return { gp, player, autoplay, fetchChannel, store, selfDestruct };
}

/**
 * Let the fire-and-forget handlers finish. The refill loop chains several
 * awaits per iteration, so this has to be generous rather than exact.
 */
async function settle(turns = 40): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/**
 * A track that played all the way through. `position` matters: a "finished"
 * end far short of the runtime is read as a truncated stream, which is a
 * different code path entirely.
 */
function endNaturally(player: FakePlayer, ended = lastPlayed(player)): void {
  // A track only ends naturally after it started playing.
  if (!player.startedSincePlay) player.startQuietly();
  player.position = TRACK_MS;
  // The node reports the position it just reached, as it does every few
  // seconds; the player only trusts a position a player update delivered.
  player.emit('update', { state: { position: TRACK_MS } });
  // Lavalink names the track that ended in every end event; the guard
  // against duplicated ends relies on it, so the fake does the same.
  player.emit('end', { reason: 'finished', track: ended });
}

/**
 * The track the fake node reports in an event, shaped the way a real Lavalink
 * node shapes it.
 *
 * The `encoded` blob is deliberately NOT the blob that was handed to
 * `playTrack`. Lavalink re-encodes the live track for every event it sends,
 * and the playback position is part of that encoding, so the string that comes
 * back when a song ends is never the string that was sent when it started.
 * Modelling that faithfully is the whole point: a fake that echoed the blob
 * back let a guard comparing `encoded` pass every test while wedging the
 * player after one track in production.
 */
function lavalinkEventTrack(
  encoded: string,
  positionMs: number,
  userData?: { readonly playSeq: number },
): {
  readonly encoded: string;
  readonly info: { readonly identifier: string };
  readonly userData?: { readonly playSeq: number };
} {
  return {
    encoded: `${encoded}@${String(positionMs)}`,
    // Fixtures use `encoded-<id>` for a track whose identifier is `<id>`.
    info: { identifier: encoded.replace(/^encoded-/u, '') },
    // Lavalink echoes whatever `userData` the track was played with.
    ...(userData === undefined ? {} : { userData }),
  };
}

/** The track the fake node is "playing": whatever `playTrack` was last given. */
function lastPlayed(player: FakePlayer):
  | {
      readonly encoded: string;
      readonly info: { readonly identifier: string };
      readonly userData?: { readonly playSeq: number };
    }
  | undefined {
  const calls = player.playTrack.mock.calls;
  const last = calls[calls.length - 1]?.[0];
  return last === undefined
    ? undefined
    : lavalinkEventTrack(last.track.encoded, player.position, last.track.userData);
}

/* ---------------------------------------------------------------------- tests */

describe('GuildPlayer low-water autoplay refill', () => {
  it('tops the queue up to target when a track starts with nothing behind it', async () => {
    const h = harness({
      autoplayEnabled: true,
      lowWaterMark: 2,
      targetQueueSize: 4,
      autoplay: (_guildId, count) => Promise.resolve(picks(count)),
    });

    await h.gp.enqueue([track('t1', 'Song One')]);
    h.player.emit('start');
    await settle();

    // Upcoming was 0, so the request asks for a full target's worth.
    expect(h.autoplay).toHaveBeenCalledTimes(1);
    expect(h.autoplay).toHaveBeenCalledWith('guild-1', 4);
    expect(h.gp.queue.upcoming).toHaveLength(4);
    expect(h.gp.autoplayThresholds).toEqual({ lowWaterMark: 2, targetQueueSize: 4 });
  });

  it('does not refill while the queue is above the low-water mark', async () => {
    const h = harness({ autoplayEnabled: true, lowWaterMark: 2, targetQueueSize: 4 });

    await h.gp.enqueue([1, 2, 3, 4, 5].map((n) => track(`t${String(n)}`, `Song ${String(n)}`)));
    h.player.emit('start');
    await settle();

    expect(h.gp.queue.upcoming).toHaveLength(4);
    expect(h.autoplay).not.toHaveBeenCalled();
  });

  it('runs one refill at a time, and none once the queue is full', async () => {
    let release: ((tracks: readonly QueuedTrack[]) => void) | undefined;
    const pending = new Promise<readonly QueuedTrack[]>((resolve) => {
      release = resolve;
    });
    const h = harness({
      autoplayEnabled: true,
      lowWaterMark: 2,
      targetQueueSize: 4,
      autoplay: () => pending,
    });

    await h.gp.enqueue([track('t1', 'Song One')]);
    h.player.emit('start');
    h.player.emit('start');
    await settle(3);

    // The second start landed while the first request was still in flight.
    expect(h.autoplay).toHaveBeenCalledTimes(1);

    release?.(picks(4));
    await settle();
    expect(h.gp.queue.upcoming).toHaveLength(4);

    h.player.emit('start');
    await settle();
    expect(h.autoplay).toHaveBeenCalledTimes(1);
  });

  it('keeps asking until the target is reached when each request underdelivers', async () => {
    let issued = 0;
    const h = harness({
      autoplayEnabled: true,
      lowWaterMark: 2,
      targetQueueSize: 4,
      autoplay: () => {
        issued += 1;
        return Promise.resolve([pick(`drip-${String(issued)}`)]);
      },
    });

    await h.gp.enqueue([track('t1', 'Song One')]);
    h.player.emit('start');
    await settle();

    // 0 → 1 → 2 → 3 → 4 upcoming: four requests, then the shortfall is zero.
    expect(h.autoplay).toHaveBeenCalledTimes(4);
    expect(h.gp.queue.upcoming).toHaveLength(4);
  });

  it('stops the moment a request comes back empty, instead of spinning', async () => {
    let issued = 0;
    const h = harness({
      autoplayEnabled: true,
      lowWaterMark: 2,
      targetQueueSize: 4,
      autoplay: () => {
        issued += 1;
        return Promise.resolve(issued <= 2 ? [pick(`drip-${String(issued)}`)] : []);
      },
    });

    await h.gp.enqueue([track('t1', 'Song One')]);
    h.player.emit('start');
    await settle();

    // Two productive requests plus the empty one that ends the loop — an
    // exhausted pool must cost one failed request, not a hot loop.
    expect(h.autoplay).toHaveBeenCalledTimes(3);
    expect(h.gp.queue.upcoming).toHaveLength(2);
  });

  it('never asks while autoplay is off, and refills the moment it is switched on', async () => {
    const h = harness({
      autoplayEnabled: false,
      lowWaterMark: 2,
      targetQueueSize: 4,
      autoplay: (_guildId, count) => Promise.resolve(picks(count)),
    });

    await h.gp.enqueue([track('t1', 'Song One')]);
    h.player.emit('start');
    await settle();
    expect(h.autoplay).not.toHaveBeenCalled();
    expect(h.gp.autoplayEnabled).toBe(false);

    h.gp.setAutoplayEnabled(true);
    await settle();

    expect(h.gp.autoplayEnabled).toBe(true);
    expect(h.autoplay).toHaveBeenCalledWith('guild-1', 4);
    expect(h.gp.queue.upcoming).toHaveLength(4);
  });
});

describe('GuildPlayer drained-queue autoplay', () => {
  it('continues playing when the last track ends', async () => {
    const h = harness({
      autoplayEnabled: true,
      lowWaterMark: 2,
      targetQueueSize: 4,
      autoplay: (_guildId, count) => Promise.resolve(picks(count)),
    });

    await h.gp.enqueue([track('t1', 'Song One')]);
    endNaturally(h.player);
    await settle();

    // The drain path asks for a full target, not a shortfall.
    expect(h.autoplay).toHaveBeenCalledWith('guild-1', 4);
    expect(h.gp.queue.current?.identifier).toBe('auto-0');
    expect(h.gp.queue.upcoming).toHaveLength(3);
    expect(played(h.player)).toEqual(['encoded-t1', 'encoded-auto-0']);
    expect(h.store.recordHistory).toHaveBeenCalledTimes(1);
  });

  it('ends the queue only when autoplay has nothing left to give', async () => {
    const h = harness({ autoplayEnabled: true, autoplay: () => Promise.resolve([]) });

    await h.gp.enqueue([track('t1', 'Song One')]);
    endNaturally(h.player);
    await settle();

    expect(h.autoplay).toHaveBeenCalledTimes(1);
    // The "queue finished" notice is the only thing that goes out, and nothing
    // was handed to Lavalink a second time.
    expect(h.fetchChannel).toHaveBeenCalledWith('text-1');
    expect(played(h.player)).toEqual(['encoded-t1']);
    expect(h.gp.isPlaying).toBe(false);
  });

  it('retries once after a failed request and resumes playback', async () => {
    vi.useFakeTimers();
    try {
      let attempt = 0;
      const h = harness({
        autoplayEnabled: true,
        autoplay: () => {
          attempt += 1;
          return attempt === 1
            ? Promise.reject(new Error('recommender unavailable'))
            : Promise.resolve(picks(2, 'retry'));
        },
      });

      await h.gp.enqueue([track('t1', 'Song One')]);
      endNaturally(h.player);
      await vi.advanceTimersByTimeAsync(0);

      // The first attempt failed; nothing new is playing yet.
      expect(h.autoplay).toHaveBeenCalledTimes(1);
      expect(played(h.player)).toEqual(['encoded-t1']);

      await vi.advanceTimersByTimeAsync(5_000);

      expect(h.autoplay).toHaveBeenCalledTimes(2);
      expect(played(h.player)).toEqual(['encoded-t1', 'encoded-retry-0']);
      expect(h.gp.queue.current?.identifier).toBe('retry-0');
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back to autoplay when the last track will not play at all', async () => {
    const h = harness({
      autoplayEnabled: true,
      autoplay: (_guildId, count) => Promise.resolve(picks(count, 'rescue')),
    });
    h.player.playTrack.mockRejectedValueOnce(new Error('node refused the track'));

    await h.gp.enqueue([track('t1', 'Song One')]);
    await settle();

    // An unplayable last track is a drained queue, and autoplay gets its say
    // before the player parks.
    expect(h.autoplay).toHaveBeenCalledWith('guild-1', 4);
    expect(played(h.player)).toEqual(['encoded-t1', 'encoded-rescue-0']);
    expect(h.gp.queue.current?.identifier).toBe('rescue-0');
  });
});

describe('GuildPlayer queue mutation', () => {
  it('removes every matching upcoming track and leaves the rest alone', async () => {
    const h = harness({ autoplayEnabled: false });

    await h.gp.enqueue([
      track('t1', 'Playing'),
      track('bad-1', 'Bad'),
      track('t2', 'Good'),
      track('bad-2', 'Bad'),
      track('t3', 'Other'),
    ]);
    h.player.emit('start');

    const removed = h.gp.removeUpcomingWhere((candidate) => candidate.title === 'Bad');

    // Returned in queue order, however the removal walked the list.
    expect(removed.map((entry) => entry.identifier)).toEqual(['bad-1', 'bad-2']);
    expect(h.gp.queue.upcoming.map((entry) => entry.identifier)).toEqual(['t2', 't3']);
    // The playing track is history, not a candidate for removal.
    expect(h.gp.queue.current?.identifier).toBe('t1');
    expect(h.gp.removeUpcomingWhere((candidate) => candidate.title === 'Bad')).toEqual([]);
  });

  it('advances exactly once when the same track end arrives twice', async () => {
    const h = harness({ autoplayEnabled: false });

    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two'), track('t3', 'Three')]);
    expect(h.gp.queue.currentIndex).toBe(0);

    // A duplicated end event: both describe t1, and the second arrives while
    // the track the first one started is already playing. It must not push
    // the queue on again.
    const ended = lastPlayed(h.player);
    endNaturally(h.player, ended);
    endNaturally(h.player, ended);
    await settle();

    expect(h.gp.queue.currentIndex).toBe(1);
    expect(played(h.player)).toEqual(['encoded-t1', 'encoded-t2']);
  });
});

describe('GuildPlayer track-end correlation', () => {
  /**
   * The regression this suite exists for.
   *
   * Lavalink re-encodes the live track for every event it emits, and the
   * playback position is part of that encoding, so the `encoded` blob reported
   * when a song ends is never the blob that was handed over when it started.
   * A guard that compared the two called every natural end "an end for some
   * other track" and returned without advancing: the first song played, and
   * the session then sat silent with a full queue. `lavalinkEventTrack` models
   * that drift, so this asserts the property rather than the byte string.
   */
  it('starts the next queued track when the end reports a re-encoded blob', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'Song One'), track('t2', 'Song Two')]);
    h.player.emit('start');
    await settle();

    const ended = lastPlayed(h.player);
    expect(ended?.encoded).not.toBe('encoded-t1');
    expect(ended?.info.identifier).toBe('t1');

    endNaturally(h.player);
    await settle();

    expect(played(h.player)).toEqual(['encoded-t1', 'encoded-t2']);
    expect(h.gp.queue.current?.identifier).toBe('t2');
  });

  it('advances the cursor exactly once for one natural end', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'Song One'), track('t2', 'Song Two'), track('t3', 'Three')]);
    h.player.emit('start');
    await settle();
    expect(h.gp.queue.currentIndex).toBe(0);

    endNaturally(h.player);
    await settle();

    expect(h.gp.queue.currentIndex).toBe(1);
    expect(played(h.player)).toHaveLength(2);
  });

  it('ignores an end naming a track the queue has already moved past', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'Song One'), track('t2', 'Song Two'), track('t3', 'Three')]);
    h.player.emit('start');
    await settle();

    endNaturally(h.player);
    await settle();
    expect(h.gp.queue.current?.identifier).toBe('t2');

    // A duplicate of the FIRST track's end, arriving late. It names t1, which
    // is no longer current, so it must not push the queue on to t3.
    h.player.position = TRACK_MS;
    h.player.emit('end', { reason: 'finished', track: lavalinkEventTrack('encoded-t1', TRACK_MS) });
    await settle();

    expect(h.gp.queue.current?.identifier).toBe('t2');
    expect(played(h.player)).toEqual(['encoded-t1', 'encoded-t2']);
  });

  it('tells two plays of the same song apart', async () => {
    // The case an identifier cannot answer: the SAME track queued twice. A
    // duplicated end for the first play must not be read as the end of the
    // second, or the queue advances past a song that never played.
    const h = harness();
    await h.gp.enqueue([
      track('t1', 'Song One'),
      track('t1', 'Song One Again'),
      track('t2', 'Two'),
    ]);
    h.player.emit('start');
    await settle();

    const firstPlay = lastPlayed(h.player);
    expect(firstPlay?.userData?.playSeq).toBe(1);

    endNaturally(h.player);
    await settle();
    expect(played(h.player)).toHaveLength(2);

    // The first play's end, arriving again. Same identifier as what is now
    // playing; only the play token distinguishes them.
    h.player.emit('end', { reason: 'finished', track: firstPlay });
    await settle();

    expect(played(h.player)).toHaveLength(2);
    expect(h.gp.queue.current?.title).toBe('Song One Again');
  });

  it('ignores a repeat of the end for the play that is current', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'Song One'), track('t2', 'Song Two'), track('t3', 'Three')]);
    h.player.emit('start');
    await settle();

    const ended = lastPlayed(h.player);
    endNaturally(h.player, ended);
    await settle();
    endNaturally(h.player, ended);
    await settle();

    expect(played(h.player)).toEqual(['encoded-t1', 'encoded-t2']);
    expect(h.gp.queue.currentIndex).toBe(1);
  });

  it('does not let a duplicated end restart the music after a stop', async () => {
    // `stop()` empties the queue, so `current` is null and the identity guard
    // cannot help. Without the per-play guard the repeat would re-enter the
    // end handler with `#stopRequested` already spent and hand straight over
    // to autoplay — the music would come back after /stop.
    const h = harness({
      autoplayEnabled: true,
      autoplay: (_g, count) => Promise.resolve(picks(count)),
    });
    await h.gp.enqueue([track('t1', 'Song One')]);
    h.player.emit('start');
    await settle();
    h.autoplay.mockClear();

    await h.gp.stop();
    await settle();
    const afterStop = played(h.player).length;

    h.player.emit('end', { reason: 'stopped', track: lastPlayed(h.player) });
    await settle();

    expect(played(h.player)).toHaveLength(afterStop);
    expect(h.autoplay).not.toHaveBeenCalled();
  });

  it('ignores an end for a play this process never started', async () => {
    // A resumed Lavalink session can replay its last event at a player that
    // has not been handed a track yet. Advancing on it would skip the first
    // track of the queue that is about to be restored.
    const h = harness();
    h.player.emit('end', {
      reason: 'finished',
      track: lavalinkEventTrack('encoded-ghost', TRACK_MS),
    });
    await settle();

    expect(played(h.player)).toHaveLength(0);
    expect(h.gp.queue.currentIndex).toBe(-1);
  });

  it('does not treat a load failure that never played as a duplicate', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'Song One'), track('t2', 'Song Two')]);
    // No 'start': the source refused the track outright. The end still has to
    // advance the queue — a track that never produced a frame is exactly the
    // case the duplicate guard must not swallow, or one unplayable song would
    // end the session.
    h.player.emit('end', {
      reason: 'loadFailed',
      track: lavalinkEventTrack('encoded-t1', 0),
    });
    await settle();

    expect(played(h.player)).toEqual(['encoded-t1', 'encoded-t2']);
  });
});

describe('GuildPlayer playback controls', () => {
  it('pauses and resumes through the node', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One')]);

    await h.gp.pause();
    expect(h.player.setPaused).toHaveBeenCalledWith(true);
    expect(h.gp.paused).toBe(true);

    await h.gp.resume();
    expect(h.player.setPaused).toHaveBeenLastCalledWith(false);
    expect(h.gp.paused).toBe(false);
  });

  it('sets volume and seeks on the node', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One')]);

    await h.gp.setVolume(42);
    expect(h.player.setGlobalVolume).toHaveBeenCalledWith(42);
    expect(h.gp.volume).toBe(42);

    await h.gp.seekTo(30_000);
    expect(h.player.seekTo).toHaveBeenCalledWith(30_000);
  });

  it('replays the same track on a natural end in track-loop mode', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two')]);
    h.gp.setLoopMode('track');

    endNaturally(h.player);
    await settle();

    expect(played(h.player)).toEqual(['encoded-t1', 'encoded-t1']);
    expect(h.gp.queue.currentIndex).toBe(0);
  });

  it('skips through stopTrack and advances on the end it provokes', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two')]);
    h.player.emit('start', {});

    await h.gp.skip();
    expect(h.player.stopTrack).toHaveBeenCalledTimes(1);
    await settle();

    expect(h.gp.queue.current?.identifier).toBe('t2');
    expect(played(h.player)).toEqual(['encoded-t1', 'encoded-t2']);
    // A real skip is a rejection, and must be recorded as one.
    // History is stamped with the room it played in, so two channels of one
    // server keep separate anti-repeat.
    expect(h.store.recordHistory).toHaveBeenCalledWith(
      'guild-1',
      'voice-1',
      expect.objectContaining({ identifier: 't1' }),
      expect.objectContaining({ skipped: true }),
    );
  });
});

/* ------------------------------------------------- autoplay failure fixtures */

interface FakeChannel {
  readonly isSendable: () => boolean;
  readonly send: ReturnType<typeof vi.fn<(payload: unknown) => Promise<void>>>;
}

/**
 * Make the bound text channel accept messages, so the notices the player sends
 * can be counted. The default harness resolves the fetch to null, which is
 * enough to prove "something was announced" but not WHAT, or how often.
 */
function sendableChannel(h: Harness): FakeChannel {
  const channel: FakeChannel = {
    isSendable: () => true,
    send: vi.fn((_payload: unknown) => Promise.resolve()),
  };
  // The harness types the fetch as returning null; a sendable channel is
  // exactly the shape `#notify` reaches for, so the cast is the whole point.
  h.fetchChannel.mockImplementation(() => Promise.resolve(channel as unknown as null));
  return channel;
}

/** How many plain-text notices containing `needle` went out. */
function countNotices(channel: FakeChannel, needle: string): number {
  return channel.send.mock.calls.filter(
    ([payload]) => typeof payload === 'string' && payload.includes(needle),
  ).length;
}

/**
 * `settle()` for fake-timer tests: each tick yields to the real event loop, so
 * the chained awaits in the end and refill handlers all get to run without any
 * fake clock time passing.
 */
async function tick(turns = 12): Promise<void> {
  for (let index = 0; index < turns; index += 1) {
    await vi.advanceTimersByTimeAsync(0);
  }
}

/** A promise the test decides when to settle, plus its resolver. */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: ((value: T) => void) | undefined;
  const promise = new Promise<T>((settleWith) => {
    resolve = settleWith;
  });
  return {
    promise,
    resolve: (value: T) => {
      resolve?.(value);
    },
  };
}

describe('GuildPlayer drain-time autoplay coordination', () => {
  it('waits for an in-flight refill instead of ending the queue', async () => {
    const refill = deferred<readonly QueuedTrack[]>();
    let issued = 0;
    const h = harness({
      autoplayEnabled: true,
      lowWaterMark: 2,
      targetQueueSize: 4,
      autoplay: () => {
        issued += 1;
        // Only the first request hangs; anything after it ends the refill loop.
        return issued === 1 ? refill.promise : Promise.resolve([]);
      },
    });

    await h.gp.enqueue([track('t1', 'Song One')]);
    h.player.emit('start');
    await settle();
    expect(h.autoplay).toHaveBeenCalledTimes(1);

    // The track runs out while the low-water refill is still on its way.
    endNaturally(h.player);
    await settle();

    // A refill in flight is not an empty pool: the drain waits for it rather
    // than issuing a competing request or declaring the queue finished.
    expect(h.autoplay).toHaveBeenCalledTimes(1);
    expect(h.fetchChannel).not.toHaveBeenCalled();
    expect(played(h.player)).toEqual(['encoded-t1']);

    refill.resolve(picks(4));
    await settle();

    expect(h.gp.queue.current?.identifier).toBe('auto-0');
    expect(played(h.player)).toEqual(['encoded-t1', 'encoded-auto-0']);
    expect(h.gp.isPlaying).toBe(true);
  });

  it('never starts a refill itself while the end handler is mid-flight', async () => {
    vi.useFakeTimers();
    try {
      const refill = deferred<readonly QueuedTrack[]>();
      let issued = 0;
      const h = harness({
        autoplayEnabled: true,
        lowWaterMark: 2,
        targetQueueSize: 4,
        autoplay: (_guildId, count) => {
          issued += 1;
          return issued === 1
            ? refill.promise
            : Promise.resolve(picks(count, `late-${String(issued)}`));
        },
      });
      // Hold the end handler inside its history wait, which is the window the
      // refill has to land in for this to be a test of anything.
      const history = deferred<undefined>();
      h.store.recordHistory.mockImplementation(() => history.promise);

      await h.gp.enqueue([track('t1', 'Song One')]);
      h.player.emit('start');
      await tick();
      expect(h.autoplay).toHaveBeenCalledTimes(1);

      endNaturally(h.player);
      await tick();
      expect(h.store.recordHistory).toHaveBeenCalledTimes(1);

      refill.resolve(picks(4));
      await tick();

      // The picks are queued, but nothing was handed to Lavalink: while the
      // end handler runs it owns the decision about what plays next.
      expect(h.gp.queue.upcoming.length).toBeGreaterThan(0);
      expect(played(h.player)).toEqual(['encoded-t1']);

      history.resolve(undefined);
      await tick();

      // Exactly one further start, and for the head of the refilled queue.
      expect(played(h.player)).toEqual(['encoded-t1', 'encoded-auto-0']);
      expect(h.gp.queue.current?.identifier).toBe('auto-0');
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives up on a slow history write and asks for music anyway', async () => {
    vi.useFakeTimers();
    try {
      const h = harness({
        autoplayEnabled: true,
        autoplay: (_guildId, count) => Promise.resolve(picks(count)),
      });
      // A database that never answers. Autoplay wants the finished track in
      // history, but not at the price of an open-ended silence.
      h.store.recordHistory.mockImplementation(() => new Promise<undefined>(() => undefined));

      await h.gp.enqueue([track('t1', 'Song One')]);
      endNaturally(h.player);
      await tick();

      expect(h.autoplay).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2_400);
      await tick();
      expect(h.autoplay).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(100);
      await tick();

      expect(h.autoplay).toHaveBeenCalledWith('guild-1', 4);
      expect(played(h.player)).toEqual(['encoded-t1', 'encoded-auto-0']);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('GuildPlayer autoplay failure handling', () => {
  it('retries a failing request exactly once and says so exactly once', async () => {
    vi.useFakeTimers();
    try {
      const h = harness({
        autoplayEnabled: true,
        autoplay: () => Promise.reject(new Error('recommender unavailable')),
      });
      const channel = sendableChannel(h);

      await h.gp.enqueue([track('t1', 'Song One')]);
      endNaturally(h.player);
      await tick();

      // A failure is not the end of the queue, and must not be announced as one.
      expect(h.autoplay).toHaveBeenCalledTimes(1);
      expect(countNotices(channel, "couldn't prepare")).toBe(1);
      expect(countNotices(channel, 'Queue finished')).toBe(0);

      await vi.advanceTimersByTimeAsync(5_000);
      await tick();
      expect(h.autoplay).toHaveBeenCalledTimes(2);

      // A persistent outage must not turn into a retry loop or a wall of text.
      await vi.advanceTimersByTimeAsync(30_000);
      await tick();

      expect(h.autoplay).toHaveBeenCalledTimes(2);
      expect(countNotices(channel, "couldn't prepare")).toBe(1);
      expect(countNotices(channel, 'Queue finished')).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('hands every failure that follows a track start its own retry', async () => {
    vi.useFakeTimers();
    try {
      let issued = 0;
      const h = harness({
        autoplayEnabled: true,
        lowWaterMark: 2,
        targetQueueSize: 4,
        autoplay: () => {
          issued += 1;
          // Only the first retry delivers: every other request throws, so the
          // second drain has to earn a retry of its own.
          return issued === 2
            ? Promise.resolve([pick('rescued')])
            : Promise.reject(new Error('recommender unavailable'));
        },
      });
      const channel = sendableChannel(h);

      await h.gp.enqueue([track('t1', 'Song One')]);
      endNaturally(h.player);
      await tick();
      expect(h.autoplay).toHaveBeenCalledTimes(1);
      expect(countNotices(channel, "couldn't prepare")).toBe(1);

      await vi.advanceTimersByTimeAsync(5_000);
      await tick();
      expect(played(h.player)).toEqual(['encoded-t1', 'encoded-rescued']);

      // Lavalink confirming the track is what clears the retry budget.
      h.player.emit('start');
      await tick();
      // The low-water refill fires on 'start' and fails too, but a top-up is
      // not a drain: it spends no retry and tells the channel nothing.
      expect(h.autoplay).toHaveBeenCalledTimes(3);
      expect(countNotices(channel, "couldn't prepare")).toBe(1);

      endNaturally(h.player);
      await tick();

      expect(h.autoplay).toHaveBeenCalledTimes(4);
      expect(countNotices(channel, "couldn't prepare")).toBe(2);

      await vi.advanceTimersByTimeAsync(5_000);
      await tick();
      expect(h.autoplay).toHaveBeenCalledTimes(5);
      expect(countNotices(channel, 'Queue finished')).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('treats a request that never answers as a failure, and recovers after it', async () => {
    vi.useFakeTimers();
    try {
      let issued = 0;
      const h = harness({
        autoplayEnabled: true,
        autoplay: (_guildId, count) => {
          issued += 1;
          return issued === 1
            ? new Promise<readonly QueuedTrack[]>(() => undefined)
            : Promise.resolve(picks(count, 'after-timeout'));
        },
      });
      const channel = sendableChannel(h);

      await h.gp.enqueue([track('t1', 'Song One')]);
      endNaturally(h.player);
      await tick();

      // Still inside the deadline: nothing has been decided yet.
      expect(h.autoplay).toHaveBeenCalledTimes(1);
      expect(countNotices(channel, "couldn't prepare")).toBe(0);

      await vi.advanceTimersByTimeAsync(45_000);
      await tick();

      expect(countNotices(channel, "couldn't prepare")).toBe(1);
      expect(played(h.player)).toEqual(['encoded-t1']);

      await vi.advanceTimersByTimeAsync(5_000);
      await tick();

      // The hung request left no in-flight marker behind: the retry could ask
      // again, and the answer got the music going.
      expect(h.autoplay).toHaveBeenCalledTimes(2);
      expect(played(h.player)).toEqual(['encoded-t1', 'encoded-after-timeout-0']);
      expect(h.gp.queue.current?.identifier).toBe('after-timeout-0');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('GuildPlayer autoplay after parking and stopping', () => {
  it('restarts a parked player when autoplay is switched on', async () => {
    const h = harness({
      autoplayEnabled: false,
      autoplay: (_guildId, count) => Promise.resolve(picks(count, 'restart')),
    });

    await h.gp.enqueue([track('t1', 'Song One')]);
    endNaturally(h.player);
    await settle();

    // Parked: the queue finished with autoplay off, so nothing was asked for.
    expect(h.autoplay).not.toHaveBeenCalled();
    expect(h.gp.isPlaying).toBe(false);

    h.gp.setAutoplayEnabled(true);
    await settle();

    // Switching autoplay on right after "queue finished" is the likeliest
    // moment for it: a parked player has nothing to top up, it needs starting.
    expect(h.autoplay).toHaveBeenCalledWith('guild-1', 4);
    expect(played(h.player)).toEqual(['encoded-t1', 'encoded-restart-0']);
    expect(h.gp.queue.current?.identifier).toBe('restart-0');
    expect(h.gp.isPlaying).toBe(true);
  });

  it('does not let a stop on an idle player suppress the next natural drain', async () => {
    const h = harness({ autoplayEnabled: true, autoplay: () => Promise.resolve([]) });
    // Nothing is playing, so a real node answers the stop with silence rather
    // than an end event; the shared fake would otherwise invent one for a
    // track that never played.
    h.player.stopTrack.mockImplementationOnce(() => Promise.resolve());

    await h.gp.stop();
    await settle();
    expect(h.gp.isPlaying).toBe(false);

    await h.gp.enqueue([track('t1', 'Song One')]);
    h.player.emit('start');
    await settle();
    // The low-water refill has nothing to give, so the queue really does drain.
    expect(h.autoplay).toHaveBeenCalledTimes(1);

    endNaturally(h.player);
    await settle();

    // The drain asked for music: the idle stop never armed the flag that
    // cancels autoplay, so it could not linger to kill this session.
    expect(h.autoplay).toHaveBeenCalledTimes(2);
    expect(h.fetchChannel).toHaveBeenCalledWith('text-1');
  });
});

describe('GuildPlayer listener identity', () => {
  it('adopts the first person who requests a track as the primary listener', async () => {
    const h = harness();
    const requested: QueuedTrack = { ...track('t1', 'One'), requestedById: '111111111111111111' };
    expect(h.gp.listenerId).toBeNull();

    await h.gp.enqueue([requested]);
    await h.gp.enqueue([{ ...track('t2', 'Two'), requestedById: '222222222222222222' }]);

    // First requester keeps the session; a later request does not steal it.
    expect(h.gp.listenerId).toBe('111111111111111111');
    expect(h.store.scheduleSave).toHaveBeenLastCalledWith(
      'guild-1',
      expect.anything(),
      expect.objectContaining({ listenerId: '111111111111111111' }),
    );
  });

  it('ignores autoplay picks and restored placeholders when choosing a listener', async () => {
    const h = harness();
    await h.gp.enqueue([
      track('a1', 'Auto', 'autoplay'),
      { ...track('r1', 'Restored'), requestedById: '0' },
    ]);
    expect(h.gp.listenerId).toBeNull();
  });

  it('changes hands only through an explicit claim, and reports it', async () => {
    const h = harness();
    await h.gp.enqueue([{ ...track('t1', 'One'), requestedById: '111111111111111111' }]);
    h.gp.setListener('333333333333333333');
    expect(h.gp.listenerId).toBe('333333333333333333');
    expect(h.gp.snapshot().listenerId).toBe('333333333333333333');
  });

  it('resumes a parked queue through autoplay without a new request', async () => {
    const h = harness({
      autoplayEnabled: true,
      autoplay: (_g, count) => Promise.resolve(picks(count)),
    });
    // A restored queue whose cursor is past its end: nothing to play.
    h.gp.queue.restore([track('old', 'Old')], 0, 'off');
    h.gp.queue.skip();
    expect(h.gp.queue.current).toBeNull();

    const resumed = await h.gp.resumeAutoplay();
    await settle();

    expect(resumed).toBe(true);
    expect(h.autoplay).toHaveBeenCalledWith('guild-1', 4);
    expect(played(h.player).length).toBeGreaterThan(0);
  });

  it('exposes the canonical track key in snapshots for dashboard actions', async () => {
    const h = harness();
    await h.gp.enqueue([{ ...track('t1', 'Blinding Lights'), author: 'The Weeknd' }]);
    expect(h.gp.snapshot().current?.trackKey).toBe('weeknd::blinding lights');
  });
});

describe('GuildPlayer empty-room playback', () => {
  it('pauses when the last listener leaves and resumes when somebody joins', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One')]);
    expect(h.gp.isPlaying).toBe(true);

    h.gp.onOccupancyChange(false);
    await settle();
    expect(h.player.paused).toBe(true);

    h.gp.onOccupancyChange(true);
    await settle();
    expect(h.player.paused).toBe(false);
  });

  it('repeating "still empty" neither re-pauses nor re-announces', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One')]);

    h.gp.onOccupancyChange(false);
    await settle();
    h.player.setPaused.mockClear();
    h.gp.onOccupancyChange(false);
    h.gp.onOccupancyChange(false);
    await settle();

    expect(h.player.setPaused).not.toHaveBeenCalled();
  });

  it('leaves a pause a person asked for alone when the room fills again', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One')]);
    await h.gp.pause();

    h.gp.onOccupancyChange(false);
    await settle();
    h.gp.onOccupancyChange(true);
    await settle();

    expect(h.player.paused).toBe(true);
  });

  it('never asks for autoplay when the queue drains with nobody in the channel', async () => {
    const h = harness({ autoplayEnabled: true, autoplay: () => Promise.resolve(picks(2)) });
    await h.gp.enqueue([track('t1', 'One')]);
    h.gp.onOccupancyChange(false);
    await settle();
    h.autoplay.mockClear();

    endNaturally(h.player);
    await settle();

    expect(h.autoplay).not.toHaveBeenCalled();
  });

  it('starts a queue that was parked while the room was empty', async () => {
    // Music somebody queued, that ran on while the room emptied. Picking it up
    // when they come back is continuing what was asked for.
    const h = harness();
    h.gp.onOccupancyChange(false);
    await settle();
    h.gp.queue.restore([track('saved', 'Saved')], 0, 'off');
    expect(h.gp.isPlaying).toBe(false);

    h.gp.onOccupancyChange(true);
    await settle();

    expect(played(h.player)).toEqual(['encoded-saved']);
  });

  /**
   * The 24/7 restore is a different thing entirely, and used to be treated the
   * same. Reported from live use: "the bot suddenly joins the VC and starts
   * playing, I gave no command" — a container restart while somebody happened
   * to be standing in the 24/7 channel.
   */
  describe('a restored queue nobody has asked for', () => {
    it('does not start when somebody walks in', async () => {
      const h = harness();
      h.gp.onOccupancyChange(false);
      await settle();
      h.gp.queue.restore([track('saved', 'Saved')], 0, 'off');
      h.gp.armRestoredQueue();

      h.gp.onOccupancyChange(true);
      await settle();

      expect(played(h.player)).toEqual([]);
      expect(h.gp.isPlaying).toBe(false);
    });

    it('does not let autoplay invent tracks for them either', async () => {
      // Worse than resuming a queue: this is music that never existed until
      // somebody walked past.
      const h = harness({ autoplayEnabled: true, autoplay: () => Promise.resolve(picks(2)) });
      h.gp.onOccupancyChange(false);
      await settle();
      h.gp.armRestoredQueue();

      h.gp.onOccupancyChange(true);
      await settle();

      expect(h.autoplay).not.toHaveBeenCalled();
      expect(played(h.player)).toEqual([]);
    });

    it('plays as soon as somebody actually asks', async () => {
      const h = harness();
      h.gp.onOccupancyChange(false);
      await settle();
      h.gp.queue.restore([track('saved', 'Saved')], 0, 'off');
      h.gp.armRestoredQueue();
      h.gp.onOccupancyChange(true);
      await settle();
      expect(played(h.player)).toEqual([]);

      // `/join` resumes from the saved cursor; `/play` would enqueue.
      await h.gp.jumpTo(0);
      await settle();

      expect(played(h.player)).toEqual(['encoded-saved']);
    });

    it('stops waiting once it has been asked, so the room behaves normally after', async () => {
      const h = harness();
      h.gp.queue.restore([track('a', 'A'), track('b', 'B')], 0, 'off');
      h.gp.armRestoredQueue();
      await h.gp.jumpTo(0);
      await settle();

      // Everyone leaves and comes back: this is now ordinary paused music.
      h.gp.onOccupancyChange(false);
      await settle();
      h.gp.onOccupancyChange(true);
      await settle();

      expect(h.gp.paused).toBe(false);
    });
  });

  it('starts the radio for an arriving listener when the parked queue is empty', async () => {
    const h = harness({ autoplayEnabled: true, autoplay: () => Promise.resolve(picks(2)) });
    h.gp.onOccupancyChange(false);
    await settle();
    expect(await h.gp.resumeAutoplay()).toBe(false);

    h.gp.onOccupancyChange(true);
    await settle();

    expect(h.autoplay).toHaveBeenCalled();
    expect(played(h.player).length).toBeGreaterThan(0);
  });
});

describe('GuildPlayer.whenTrackStarts', () => {
  it('answers with the moment Lavalink reported the start', async () => {
    const h = harness();
    const started = h.gp.whenTrackStarts(1_000);

    await h.gp.enqueue([track('t1', 'Song One')]);
    const before = Date.now();
    h.player.emit('start');

    const at = await started;
    expect(at).toBeGreaterThanOrEqual(before);
    expect(at).toBeLessThanOrEqual(Date.now());
  });

  it('gives up quietly when nothing starts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const h = harness();
      const started = h.gp.whenTrackStarts(1_000);
      vi.advanceTimersByTime(1_000);

      await expect(started).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('GuildPlayer leaving when nothing plays', () => {
  /**
   * The rule under test: nothing playing for the idle timeout means the bot
   * leaves. Voice-state events — which arrive for every mute and every move
   * anywhere in the server — must neither cancel that countdown nor restart it.
   *
   * Only timeouts are faked; `settle` needs real `setImmediate` to let the
   * player's own promise chains finish.
   */
  const IDLE_MS = 300_000;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  async function finishOnlyTrack(h: Harness): Promise<void> {
    await h.gp.enqueue([track('t1', 'Song One')]);
    h.player.emit('start');
    endNaturally(h.player);
    await settle();
  }

  it('leaves after the queue finishes, even when someone unmutes in the meantime', async () => {
    const h = harness();
    h.gp.onOccupancyChange(true);
    await finishOnlyTrack(h);

    vi.advanceTimersByTime(120_000);
    // A mute toggle: people are still there, nothing changed about the music.
    h.gp.onOccupancyChange(true);
    vi.advanceTimersByTime(IDLE_MS - 120_000);

    expect(h.selfDestruct).toHaveBeenCalledWith('guild-1', 'idle-timeout');
  });

  it('does not push the leave back on every voice event in an empty room', async () => {
    const h = harness();
    h.gp.onOccupancyChange(false);
    await settle();

    vi.advanceTimersByTime(200_000);
    h.gp.onOccupancyChange(false);
    vi.advanceTimersByTime(IDLE_MS - 200_000);

    expect(h.selfDestruct).toHaveBeenCalledWith('guild-1', 'idle-timeout');
  });

  it('leaves when joined and never given a song', () => {
    const h = harness();
    h.gp.onOccupancyChange(true);

    vi.advanceTimersByTime(IDLE_MS);

    expect(h.selfDestruct).toHaveBeenCalledWith('guild-1', 'idle-timeout');
  });

  it('counts a forgotten pause as nothing playing', async () => {
    const h = harness();
    h.gp.onOccupancyChange(true);
    await h.gp.enqueue([track('t1', 'Song One')]);
    h.player.emit('start');
    await h.gp.pause();

    vi.advanceTimersByTime(IDLE_MS);

    expect(h.selfDestruct).toHaveBeenCalledWith('guild-1', 'idle-timeout');
  });

  it('stays when the pause is lifted in time', async () => {
    const h = harness();
    h.gp.onOccupancyChange(true);
    await h.gp.enqueue([track('t1', 'Song One')]);
    h.player.emit('start');
    await h.gp.pause();

    vi.advanceTimersByTime(IDLE_MS - 1_000);
    await h.gp.resume();
    vi.advanceTimersByTime(IDLE_MS * 4);

    expect(h.selfDestruct).not.toHaveBeenCalled();
  });

  it('never leaves while music plays, whatever the room does', async () => {
    const h = harness();
    h.gp.onOccupancyChange(true);
    await h.gp.enqueue([track('t1', 'Song One')]);
    h.player.emit('start');

    for (let minute = 0; minute < 60; minute += 1) {
      h.gp.onOccupancyChange(true);
      vi.advanceTimersByTime(60_000);
    }

    expect(h.selfDestruct).not.toHaveBeenCalled();
  });

  it('never leaves in 24/7 mode, and starts counting the moment it is switched off', () => {
    const h = harness({ stayConnected: true });
    h.gp.onOccupancyChange(false);
    vi.advanceTimersByTime(IDLE_MS * 12);
    expect(h.selfDestruct).not.toHaveBeenCalled();

    h.gp.setStayConnected(false);
    vi.advanceTimersByTime(IDLE_MS);

    expect(h.selfDestruct).toHaveBeenCalledWith('guild-1', 'idle-timeout');
  });

  it('applies a changed auto-leave to a room that is already idle', () => {
    const h = harness();
    h.gp.onOccupancyChange(true);

    h.gp.setIdleTimeout(60);
    vi.advanceTimersByTime(60_000);

    expect(h.selfDestruct).toHaveBeenCalledWith('guild-1', 'idle-timeout');
  });
});

describe('GuildPlayer.startAt (resuming after a restart)', () => {
  it('plays the saved track from the saved position in one request', async () => {
    const h = harness();
    h.gp.queue.restore([track('a', 'A'), track('b', 'B'), track('c', 'C')], 0, 'off');
    h.gp.armRestoredQueue();

    await h.gp.startAt(1, 73_000);
    await settle();

    // One play, already at the right spot: no audible blip from the top of
    // the song before a separate seek lands.
    expect(h.player.playTrack).toHaveBeenCalledTimes(1);
    expect(h.player.playTrack.mock.calls[0]?.[0]).toMatchObject({
      track: { encoded: 'encoded-b' },
      position: 73_000,
    });
    expect(h.player.seekTo).not.toHaveBeenCalled();
    expect(h.gp.queue.currentIndex).toBe(1);
    expect(h.gp.isPlaying).toBe(true);
    // Saved, so the queue row follows the cursor.
    expect(h.store.scheduleSave).toHaveBeenCalled();
  });

  it('sends no position when starting from the top', async () => {
    const h = harness();
    h.gp.queue.restore([track('a', 'A'), track('b', 'B')], 0, 'off');

    await h.gp.startAt(0, 0);
    await settle();

    expect(h.player.playTrack.mock.calls[0]?.[0]).not.toHaveProperty('position');
    expect(played(h.player)).toEqual(['encoded-a']);
  });

  it('returns null and plays nothing for an index outside the queue', async () => {
    const h = harness();
    h.gp.queue.restore([track('a', 'A')], 0, 'off');

    expect(await h.gp.startAt(5, 10_000)).toBeNull();
    expect(h.player.playTrack).not.toHaveBeenCalled();
  });
});

describe('GuildPlayer.whenAudioFlows', () => {
  const lavalinkPlayer = (position: number, connected = true): unknown => ({
    state: { position, connected },
  });

  it('records the estimated first-audio time once position advances', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      const h = harness();
      h.player.node.rest.getPlayer
        .mockResolvedValueOnce(lavalinkPlayer(0))
        .mockResolvedValueOnce(lavalinkPlayer(0))
        .mockResolvedValue(lavalinkPlayer(150));
      const result = h.gp.whenAudioFlows({ timeoutMs: 5_000 });
      await vi.advanceTimersByTimeAsync(200);

      // Polls at 10_000/10_100 saw zero, the third at 10_200 saw 150 ms, so the
      // raw estimate 10_050 is clamped up to the last zero poll's send time.
      await expect(result).resolves.toBe(10_100);
      h.player.node.rest.getPlayer.mockClear();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.player.node.rest.getPlayer).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses received time minus position when that is later than the last zero', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      const h = harness();
      h.player.node.rest.getPlayer.mockResolvedValue(lavalinkPlayer(40));
      await expect(h.gp.whenAudioFlows({ timeoutMs: 5_000 })).resolves.toBe(10_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('resolves undefined on timeout, even when a request hangs', async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      h.player.node.rest.getPlayer.mockReturnValue(new Promise(() => undefined));
      const result = h.gp.whenAudioFlows({ timeoutMs: 1_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(result).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops polling when the player is destroyed', async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      const result = h.gp.whenAudioFlows({ timeoutMs: 5_000 });
      await vi.advanceTimersByTimeAsync(250);
      await h.gp.destroy();
      await expect(result).resolves.toBeUndefined();
      h.player.node.rest.getPlayer.mockClear();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.player.node.rest.getPlayer).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops polling when the track ends', async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      await h.gp.enqueue([track('t1', 'Song One')]);
      const result = h.gp.whenAudioFlows({ timeoutMs: 5_000 });
      await vi.advanceTimersByTimeAsync(250);
      h.player.emit('end', { reason: 'loadFailed', track: lastPlayed(h.player) });
      await expect(result).resolves.toBeUndefined();
      h.player.node.rest.getPlayer.mockClear();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(h.player.node.rest.getPlayer).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps polling through REST failures without throwing', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      const h = harness();
      h.player.node.rest.getPlayer
        .mockRejectedValueOnce(new Error('boom'))
        .mockImplementationOnce(() => {
          throw new Error('sync boom');
        })
        .mockResolvedValue(lavalinkPlayer(30));
      const result = h.gp.whenAudioFlows({ timeoutMs: 5_000 });
      await vi.advanceTimersByTimeAsync(300);
      await expect(result).resolves.toEqual(expect.any(Number));
      expect(h.player.node.rest.getPlayer.mock.calls.length).toBeGreaterThanOrEqual(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not count a position that advances without a voice connection', async () => {
    vi.useFakeTimers();
    try {
      const h = harness();
      h.player.node.rest.getPlayer.mockResolvedValue(lavalinkPlayer(500, false));
      const result = h.gp.whenAudioFlows({ timeoutMs: 1_000 });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(result).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('GuildPlayer.destroy and the saved queue', () => {
  it('flushes the full queue by default, so an involuntary teardown can be resumed', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two')]);

    await h.gp.destroy();

    expect(h.store.flush).toHaveBeenCalledTimes(1);
    const flushed = h.store.flush.mock.calls[0]?.[1] as GuildPlayer['queue'];
    expect(flushed.tracks.map((entry) => entry.identifier)).toEqual(['t1', 't2']);
  });

  it('flushes an empty queue with discardQueue, so /disconnect leaves nothing to restore', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two')]);

    await h.gp.destroy({ discardQueue: true });

    expect(h.store.flush).toHaveBeenCalledTimes(1);
    const flushed = h.store.flush.mock.calls[0]?.[1] as GuildPlayer['queue'];
    expect(flushed.tracks).toHaveLength(0);
  });

  it('schedules no further save after a discarding destroy', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One')]);
    await h.gp.destroy({ discardQueue: true });
    h.store.scheduleSave.mockClear();

    h.gp.clearUpcoming();
    await h.gp.enqueue([track('t2', 'Two')]).catch(() => undefined);

    expect(h.store.scheduleSave).not.toHaveBeenCalled();
  });
});

describe('GuildPlayer history for plays ended by /stop and teardown', () => {
  const recorded = (h: Harness): unknown[][] => h.store.recordHistory.mock.calls as unknown[][];

  it('/stop records the stopped track once, as a play and not a skip', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two')]);
    h.player.emit('start', {});
    h.player.position = 42_000;
    h.player.emit('update', { state: { position: 42_000 } });

    await h.gp.stop();
    await settle();

    expect(recorded(h)).toHaveLength(1);
    expect(h.store.recordHistory).toHaveBeenCalledWith(
      'guild-1',
      'voice-1',
      expect.objectContaining({ identifier: 't1' }),
      expect.objectContaining({ skipped: false, playedMs: expect.any(Number) as number }),
    );
    expect((recorded(h)[0]?.[3] as { playedMs: number }).playedMs).toBeGreaterThanOrEqual(42_000);
  });

  it('a duplicate end after a stop does not write a second row', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One')]);
    h.player.emit('start', {});
    const ended = lastPlayed(h.player);
    await h.gp.stop();
    await settle();
    h.player.emit('end', { reason: 'stopped', track: ended });
    await settle();

    expect(recorded(h)).toHaveLength(1);
  });

  it('a stop on an idle player records nothing and leaves no stale snapshot', async () => {
    const h = harness();
    // Nothing is playing, so Lavalink has nothing to end.
    h.player.stopTrack.mockImplementationOnce(() => Promise.resolve());
    await h.gp.stop();
    await settle();
    expect(recorded(h)).toHaveLength(0);

    await h.gp.enqueue([track('t1', 'One')]);
    endNaturally(h.player);
    await settle();
    expect(recorded(h)).toHaveLength(1);
  });

  it('a natural finish still records once', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One')]);
    endNaturally(h.player);
    await settle();
    expect(recorded(h)).toHaveLength(1);
    expect((recorded(h)[0]?.[3] as { skipped: boolean }).skipped).toBe(false);
  });

  it('warns when a recordable end has no track to record', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One')]);
    h.gp.queue.reset();
    warn.mockClear();
    h.player.emit('end', { reason: 'stopped', track: lastPlayed(h.player) });
    await settle();

    expect(recorded(h)).toHaveLength(0);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'HISTORY_SKIPPED', reason: 'no-current-track' }),
      expect.any(String),
    );
  });

  it('destroy() mid-play records the track once', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two')]);
    h.player.emit('start', {});
    h.player.position = 30_000;

    await h.gp.destroy();

    expect(recorded(h)).toHaveLength(1);
    expect(h.store.recordHistory).toHaveBeenCalledWith(
      'guild-1',
      'voice-1',
      expect.objectContaining({ identifier: 't1' }),
      expect.objectContaining({ skipped: false }),
    );
  });

  it('destroy() on an idle player records nothing', async () => {
    const h = harness();
    await h.gp.destroy();
    expect(recorded(h)).toHaveLength(0);
  });

  it('destroy() after the track already ended records nothing more', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One')]);
    endNaturally(h.player);
    await settle();
    await h.gp.destroy();
    expect(recorded(h)).toHaveLength(1);
  });

  it('destroy() right after a /stop, before its end arrives, records the stopped play once', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One')]);
    h.player.emit('start', {});
    const ended = lastPlayed(h.player);
    // Lavalink has not answered the stop yet.
    h.player.stopTrack.mockImplementationOnce(() => Promise.resolve());
    await h.gp.stop();

    await h.gp.destroy({ discardQueue: true });
    h.player.emit('end', { reason: 'stopped', track: ended });
    await settle();

    expect(recorded(h)).toHaveLength(1);
    expect(h.store.recordHistory).toHaveBeenCalledWith(
      'guild-1',
      'voice-1',
      expect.objectContaining({ identifier: 't1' }),
      expect.objectContaining({ skipped: false }),
    );
  });

  it('a shutdown destroy (recordPlay: false) records nothing', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One')]);
    await h.gp.destroy({ recordPlay: false });
    expect(recorded(h)).toHaveLength(0);
  });

  it('destroy({ discardQueue }) flushes an empty queue and still records the playing track', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two')]);
    h.player.emit('start', {});

    await h.gp.destroy({ discardQueue: true });

    expect(recorded(h)).toHaveLength(1);
    expect(h.store.recordHistory).toHaveBeenCalledWith(
      'guild-1',
      'voice-1',
      expect.objectContaining({ identifier: 't1' }),
      expect.anything(),
    );
    const flushed = h.store.flush.mock.calls[0]?.[1] as GuildPlayer['queue'];
    expect(flushed.tracks).toHaveLength(0);
  });
});

describe('GuildPlayer history for plays replaced by a new track', () => {
  const recorded = (h: Harness): unknown[][] => h.store.recordHistory.mock.calls as unknown[][];
  const ids = (h: Harness): unknown[] =>
    recorded(h).map((call) => (call[2] as { identifier: string }).identifier);

  it('/jump records the replaced play once, as a play with the measured playedMs', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two'), track('t3', 'Three')]);
    const old = lastPlayed(h.player);
    h.player.emit('start', {});
    h.player.position = 20_000;
    h.player.emit('update', { state: { position: 20_000 } });

    await h.gp.jumpTo(2);
    // Lavalink's reply to the replacement, and a stray late end for the old play.
    h.player.emit('end', { reason: 'replaced', track: old });
    h.player.emit('end', { reason: 'stopped', track: old });
    h.player.emit('end', { reason: 'finished', track: old });
    await settle();

    expect(ids(h)).toEqual(['t1']);
    expect(h.store.recordHistory).toHaveBeenCalledWith(
      'guild-1',
      'voice-1',
      expect.objectContaining({ identifier: 't1' }),
      expect.objectContaining({ skipped: false }),
    );
    expect((recorded(h)[0]?.[3] as { playedMs: number }).playedMs).toBeGreaterThanOrEqual(20_000);
  });

  it('/previous records the replaced play once', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two')]);
    await h.gp.jumpTo(1);
    h.player.emit('start', {});
    h.store.recordHistory.mockClear();
    h.player.position = 15_000;

    await h.gp.previous();
    await settle();

    expect(ids(h)).toEqual(['t2']);
    expect((recorded(h)[0]?.[3] as { skipped: boolean }).skipped).toBe(false);
  });

  it('a play-now insert-and-jump records the replaced play once', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two')]);
    h.player.emit('start', {});
    // Play-now queues the song right after the current one, then jumps to it.
    await h.gp.enqueue([track('now', 'Now')], { next: true });
    await h.gp.jumpTo(h.gp.queue.currentIndex + 1);
    await settle();

    expect(ids(h)).toEqual(['t1']);
  });

  it('a natural end after a jump records each play exactly once', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two'), track('t3', 'Three')]);
    h.player.emit('start', {});
    await h.gp.jumpTo(1);
    h.player.emit('start', {});
    endNaturally(h.player);
    await settle();

    expect(ids(h)).toEqual(['t1', 't2']);
  });

  it('destroy() after a jump records the playing track but not the replaced one twice', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two')]);
    h.player.emit('start', {});
    await h.gp.jumpTo(1);
    h.player.emit('start', {});
    await h.gp.destroy();

    expect(ids(h)).toEqual(['t1', 't2']);
  });

  it('a first play, restart of an idle player and a fresh startAt record nothing', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two')]);
    expect(recorded(h)).toHaveLength(0);

    const fresh = harness();
    fresh.gp.queue.add([track('t1', 'One'), track('t2', 'Two')]);
    await fresh.gp.startAt(1, 5_000);
    expect(recorded(fresh)).toHaveLength(0);

    // A current track but nothing playing: restart() starts it, records nothing.
    const idle = harness();
    idle.gp.queue.add([track('t1', 'One')]);
    idle.gp.queue.jumpTo(0);
    expect(idle.gp.isPlaying).toBe(false);
    await idle.gp.restart();
    expect(idle.player.playTrack).toHaveBeenCalledTimes(1);
    expect(recorded(idle)).toHaveLength(0);
  });

  it('a play replaced before any start event is not recorded, now or later', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two'), track('t3', 'Three')]);
    h.player.emit('start', {});
    // Stale from t1: the node keeps the old position until its next update.
    h.player.position = 30_000;
    await h.gp.jumpTo(1);
    const neverHeard = lastPlayed(h.player);
    // Second jump before t2 produced any audio.
    await h.gp.jumpTo(2);
    h.player.emit('end', { reason: 'replaced', track: neverHeard });
    h.player.emit('end', { reason: 'stopped', track: neverHeard });
    h.player.emit('start', {});
    await settle();
    await h.gp.destroy();

    expect(ids(h)).toEqual(['t1', 't3']);
  });
});

describe('GuildPlayer history for plays that never started', () => {
  const recorded = (h: Harness): unknown[][] => h.store.recordHistory.mock.calls as unknown[][];
  const ids = (h: Harness): unknown[] =>
    recorded(h).map((call) => (call[2] as { identifier: string }).identifier);
  const playedMsOf = (h: Harness, index: number): number =>
    (recorded(h)[index]?.[3] as { playedMs: number }).playedMs;
  const skippedLogged = (): boolean =>
    info.mock.calls.some(
      (call) =>
        (call[0] as { event?: string; reason?: string } | undefined)?.event === 'HISTORY_SKIPPED' &&
        (call[0] as { reason?: string }).reason === 'not-started',
    );

  /** A started play A at 30 s, then a jump to B that has not produced a `start`. */
  async function jumpedBeforeStart(): Promise<Harness> {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two'), track('t3', 'Three')]);
    h.player.emit('start', {});
    h.player.position = 30_000;
    h.player.emit('update', { state: { position: 30_000 } });
    await h.gp.jumpTo(1);
    return h;
  }

  it('a jumped-to play that ends loadFailed before any start is not recorded', async () => {
    info.mockClear();
    const h = await jumpedBeforeStart();
    // Shoukaku still reports A's 30 s: it is not reset for the new track.
    h.player.emit('end', { reason: 'loadFailed', track: lastPlayed(h.player) });
    await settle();

    expect(ids(h)).toEqual(['t1']);
    expect(skippedLogged()).toBe(true);
  });

  it('a jumped-to play destroyed before its start is not recorded', async () => {
    info.mockClear();
    const h = await jumpedBeforeStart();
    await h.gp.destroy();

    expect(ids(h)).toEqual(['t1']);
    expect(skippedLogged()).toBe(true);
  });

  it('/stop on a play that never started records nothing', async () => {
    info.mockClear();
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two')]);
    // Left over from some earlier track.
    h.player.position = 30_000;
    await h.gp.stop();
    await settle();

    expect(recorded(h)).toHaveLength(0);
    expect(skippedLogged()).toBe(true);
  });

  it('measures a started play by the wall clock until a player update arrives', async () => {
    const h = await jumpedBeforeStart();
    h.player.emit('start', {});
    // Still A's 30 s: no player update has reported B's own position yet.
    await h.gp.destroy();

    expect(ids(h)).toEqual(['t1', 't2']);
    expect(playedMsOf(h, 0)).toBeGreaterThanOrEqual(30_000);
    expect(playedMsOf(h, 1)).toBeLessThan(5_000);
  });

  it('trusts the position again once a player update arrives for the new play', async () => {
    const h = await jumpedBeforeStart();
    h.player.emit('start', {});
    h.player.position = 45_000;
    h.player.emit('update', { state: { position: 45_000 } });
    await h.gp.destroy();

    expect(playedMsOf(h, 1)).toBeGreaterThanOrEqual(45_000);
  });

  it('a restored play measures from the position it was started at', async () => {
    const h = harness();
    h.gp.queue.add([track('t1', 'One'), track('t2', 'Two')]);
    await h.gp.startAt(1, 60_000);
    // Shoukaku takes the start position as the player position.
    h.player.position = 60_000;
    h.player.emit('start', {});
    await h.gp.destroy();

    expect(ids(h)).toEqual(['t2']);
    expect(playedMsOf(h, 0)).toBeGreaterThanOrEqual(60_000);
  });

  it('a started play is still recorded when a jump begins another play during the end handling', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two'), track('t3', 'Three')]);
    h.player.emit('start', {});
    h.player.position = 5_000;
    h.player.emit('update', { state: { position: 5_000 } });
    // The stuck handler's stop is answered by hand, below.
    h.player.stopTrack.mockImplementationOnce(() => Promise.resolve());
    h.player.emit('stuck', { thresholdMs: 10_000 });
    const stuck = lastPlayed(h.player);

    // The "playback error" notice awaits the channel lookup; hold it open.
    let release: () => void = () => undefined;
    h.fetchChannel.mockImplementation(
      () =>
        new Promise<null>((resolve) => {
          release = () => {
            resolve(null);
          };
        }),
    );
    h.player.emit('end', { reason: 'stopped', track: stuck });
    await settle();
    // A /jump while the end handler is parked on the notice resets the stamp.
    await h.gp.jumpTo(2);
    release();
    await settle();

    expect(ids(h)).toContain('t1');
  });

  it('a seek that resolves after a new play began does not trust the old position', async () => {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two')]);
    h.player.emit('start', {});
    h.player.position = 30_000;
    let finishSeek: () => void = () => undefined;
    h.player.seekTo.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSeek = resolve;
        }),
    );
    const seeking = h.gp.seekTo(10_000);
    await h.gp.jumpTo(1);
    h.player.emit('start', {});
    finishSeek();
    await seeking;
    await h.gp.destroy();

    // t2 started a moment ago; the stale 30 s must not be credited to it.
    expect(playedMsOf(h, ids(h).indexOf('t2'))).toBeLessThan(5_000);
  });
});

describe('GuildPlayer.positionMs across a track change', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function playingAThenJumpedToB(): Promise<Harness> {
    const h = harness();
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two')]);
    h.player.emit('start', {});
    h.player.position = 30_000;
    h.player.emit('update', { state: { position: 30_000 } });
    await h.gp.jumpTo(1);
    return h;
  }

  it('is 0, not the previous track position, before the new play starts', async () => {
    const h = await playingAThenJumpedToB();
    // Shoukaku still holds A's 30 s.
    expect(h.player.position).toBe(30_000);
    expect(h.gp.positionMs).toBe(0);
    expect(h.gp.snapshot().positionMs).toBe(0);
  });

  it('follows the wall clock after the start until a player update arrives', async () => {
    const h = await playingAThenJumpedToB();
    const now = Date.now();
    vi.spyOn(Date, 'now').mockReturnValue(now);
    h.player.emit('start', {});
    vi.spyOn(Date, 'now').mockReturnValue(now + 2_000);

    expect(h.gp.positionMs).toBe(2_000);
    // What persistence and the voice-rebuild seek would read.
    expect(h.gp.snapshot().positionMs).toBe(2_000);
  });

  it("returns the player position once an update delivers this play's own", async () => {
    const h = await playingAThenJumpedToB();
    h.player.emit('start', {});
    h.player.position = 4_000;
    h.player.emit('update', { state: { position: 4_000 } });

    expect(h.gp.positionMs).toBe(4_000);
  });

  it('reports a restore start position from the start', async () => {
    const h = harness();
    h.gp.queue.add([track('t1', 'One'), track('t2', 'Two')]);
    await h.gp.startAt(1, 60_000);
    // Shoukaku takes the start position as the player position.
    h.player.position = 60_000;

    expect(h.gp.positionMs).toBe(60_000);
    h.player.emit('start', {});
    expect(h.gp.positionMs).toBe(60_000);
  });
});

describe('GuildPlayer ignores a start that is not the current play', () => {
  const recorded = (h: Harness): unknown[][] => h.store.recordHistory.mock.calls as unknown[][];
  const ids = (h: Harness): unknown[] =>
    recorded(h).map((call) => (call[2] as { identifier: string }).identifier);
  const ignoredStart = (): boolean =>
    info.mock.calls.some(
      (call) => (call[0] as { event?: string } | undefined)?.event === 'TRACK_START_IGNORED',
    );
  const startLogs = (): number =>
    info.mock.calls.filter(
      (call) => (call[0] as { event?: string } | undefined)?.event === 'TRACK_START',
    ).length;

  it('a late start from a replaced play does not mark the new play started', async () => {
    info.mockClear();
    const started = vi.fn<(id: string) => void>();
    const events: string[] = [];
    const h = harness({
      announce: true,
      onTrackStarted: (_guildId, t) => {
        started(t.identifier);
      },
      onEvent: (type) => events.push(type),
    });
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two'), track('t3', 'Three')]);
    h.player.emit('start', { track: lastPlayed(h.player) });
    await h.gp.jumpTo(1);
    const lateB = lastPlayed(h.player);
    await h.gp.jumpTo(2);
    await settle();
    started.mockClear();
    events.length = 0;
    h.fetchChannel.mockClear();
    const logsBefore = startLogs();
    // Only the timers the announcement waits on; `settle` needs real setImmediate.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const waiter = h.gp.whenTrackStarts(60_000);
    let resolved = false;
    void waiter.then(() => {
      resolved = true;
    });

    h.player.emit('start', { track: lateB });
    await settle();
    // Past the announcement's link wait, so a (wrong) announcement would have gone out.
    await vi.advanceTimersByTimeAsync(3_000);
    vi.useRealTimers();

    expect(ignoredStart()).toBe(true);
    expect(started).not.toHaveBeenCalled();
    expect(events).not.toContain('TRACK_START');
    expect(startLogs()).toBe(logsBefore);
    expect(h.fetchChannel).not.toHaveBeenCalled();
    expect(resolved).toBe(false);

    // C never produced audio, so destroying records nothing for it.
    await h.gp.destroy();
    expect(ids(h)).toEqual(['t1']);
  });

  it("then the current play's own start works normally", async () => {
    const started = vi.fn<(id: string) => void>();
    const h = harness({
      onTrackStarted: (_guildId, t) => {
        started(t.identifier);
      },
    });
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two'), track('t3', 'Three')]);
    h.player.emit('start', { track: lastPlayed(h.player) });
    await h.gp.jumpTo(1);
    const lateB = lastPlayed(h.player);
    await h.gp.jumpTo(2);
    started.mockClear();
    const waiter = h.gp.whenTrackStarts(60_000);
    h.player.emit('start', { track: lateB });
    h.player.emit('start', { track: lastPlayed(h.player) });
    await settle();

    expect(await waiter).toBeGreaterThan(0);
    expect(started).toHaveBeenCalledTimes(1);
    expect(started).toHaveBeenCalledWith('t3');
    await h.gp.destroy();
    expect(ids(h)).toEqual(['t1', 't3']);
  });

  it('a start carrying the current token behaves as before', async () => {
    const started = vi.fn<(id: string) => void>();
    const h = harness({
      onTrackStarted: (_guildId, t) => {
        started(t.identifier);
      },
    });
    await h.gp.enqueue([track('t1', 'One')]);
    h.player.emit('start', { track: lastPlayed(h.player) });
    await settle();

    expect(started).toHaveBeenCalledWith('t1');
    expect(h.gp.isPlaying).toBe(true);
    await h.gp.destroy();
    expect(ids(h)).toEqual(['t1']);
  });

  it('without a play token, a mismatched identifier is ignored and a matching one accepted', async () => {
    info.mockClear();
    const started = vi.fn<(id: string) => void>();
    const h = harness({
      onTrackStarted: (_guildId, t) => {
        started(t.identifier);
      },
    });
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two')]);
    h.player.emit('start', { track: { encoded: 'x', info: { identifier: 't1' } } });
    await settle();
    await h.gp.jumpTo(1);
    started.mockClear();

    h.player.emit('start', { track: { encoded: 'x', info: { identifier: 't1' } } });
    await settle();
    expect(ignoredStart()).toBe(true);
    expect(started).not.toHaveBeenCalled();

    h.player.emit('start', { track: { encoded: 'y', info: { identifier: 't2' } } });
    await settle();
    expect(started).toHaveBeenCalledWith('t2');
    await h.gp.destroy();
  });
});

describe('GuildPlayer source rescue races with the listener', () => {
  const recorded = (h: Harness): unknown[][] => h.store.recordHistory.mock.calls as unknown[][];
  const ids = (h: Harness): unknown[] =>
    recorded(h).map((call) => (call[2] as { identifier: string }).identifier);
  const skippedFlags = (h: Harness): unknown[] =>
    recorded(h).map((call) => (call[3] as { skipped: boolean }).skipped);

  /**
   * t1..t3 queued, play at `startIndex` started and then declared stuck; its
   * `stopped` end is delivered and the alternative lookup is held open.
   */
  async function stuckWithHeldLookup(
    options: Pick<HarnessOptions, 'autoplayEnabled' | 'autoplay'> = {},
    startIndex = 0,
  ): Promise<{
    h: Harness;
    resolveLookup: (alternative: QueuedTrack | null) => void;
    lookup: ReturnType<typeof vi.fn>;
  }> {
    let resolveLookup: (alternative: QueuedTrack | null) => void = () => undefined;
    const lookup = vi.fn(
      () =>
        new Promise<QueuedTrack | null>((resolve) => {
          resolveLookup = resolve;
        }),
    );
    const h = harness({ ...options, onFindAlternative: lookup });
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two'), track('t3', 'Three')]);
    if (startIndex > 0) await h.gp.jumpTo(startIndex);
    h.player.emit('start', {});
    h.player.position = 5_000;
    h.player.emit('update', { state: { position: 5_000 } });
    h.player.stopTrack.mockImplementationOnce(() => Promise.resolve());
    h.player.emit('stuck', { thresholdMs: 10_000 });
    h.player.emit('end', { reason: 'stopped', track: lastPlayed(h.player) });
    await settle();
    expect(lookup).toHaveBeenCalledTimes(1);
    h.fetchChannel.mockClear();
    return {
      h,
      resolveLookup: (alternative) => {
        resolveLookup(alternative);
      },
      lookup,
    };
  }

  const alt = (): QueuedTrack => ({ ...track('alt1', 'One (alt)'), source: 'soundcloud' });

  it('a rescue with nothing happening meanwhile still replaces the track', async () => {
    const { h, resolveLookup } = await stuckWithHeldLookup();
    resolveLookup(alt());
    await settle();

    expect(h.gp.queue.current?.identifier).toBe('alt1');
    expect(played(h.player).at(-1)).toBe('encoded-alt1');
    expect(h.fetchChannel).not.toHaveBeenCalled();
    await h.gp.destroy();
  });

  it('a /jump during the lookup keeps the jumped-to track', async () => {
    const { h, resolveLookup } = await stuckWithHeldLookup();
    await h.gp.jumpTo(2);
    const playsBefore = h.player.playTrack.mock.calls.length;
    resolveLookup(alt());
    await settle();

    expect(h.gp.queue.current?.identifier).toBe('t3');
    expect(h.gp.queue.currentIndex).toBe(2);
    expect(h.player.playTrack.mock.calls.length).toBe(playsBefore);
    expect(played(h.player).at(-1)).toBe('encoded-t3');
    expect(h.fetchChannel).not.toHaveBeenCalled();
    expect(ids(h)).toEqual(['t1']);
    expect(skippedFlags(h)).toEqual([false]);
    await h.gp.destroy();
  });

  it('a /previous during the lookup keeps the previous track', async () => {
    const { h, resolveLookup } = await stuckWithHeldLookup({}, 1);
    await h.gp.previous();
    const playsBefore = h.player.playTrack.mock.calls.length;
    resolveLookup(alt());
    await settle();

    expect(h.gp.queue.current?.identifier).toBe('t1');
    expect(h.player.playTrack.mock.calls.length).toBe(playsBefore);
    expect(played(h.player).at(-1)).toBe('encoded-t1');
    expect(h.fetchChannel).not.toHaveBeenCalled();
    expect(ids(h).filter((id) => id === 't2')).toHaveLength(1);
    await h.gp.destroy();
  });

  it('a jump during the lookup does not leave its intent behind for the new play', async () => {
    const { h, resolveLookup } = await stuckWithHeldLookup();
    h.gp.queue.loopMode = 'track';
    await h.gp.jumpTo(2);
    resolveLookup(alt());
    await settle();
    // t3 ends on its own: with loop on it must repeat, not be treated as a jump.
    endNaturally(h.player);
    await settle();

    expect(h.gp.queue.current?.identifier).toBe('t3');
    expect(played(h.player).at(-1)).toBe('encoded-t3');
    expect(h.player.playTrack.mock.calls.length).toBeGreaterThanOrEqual(3);
    await h.gp.destroy();
  });

  it('a /stop during the lookup plays nothing and starts no autoplay', async () => {
    const autoplay: AutoplayRequest = () => Promise.resolve([track('a1', 'Auto', 'autoplay')]);
    const { h, resolveLookup } = await stuckWithHeldLookup({ autoplayEnabled: true, autoplay });
    // The enqueue's own low-water refill is not what is under test.
    h.autoplay.mockClear();
    await h.gp.stop();
    await settle();
    const playsBefore = h.player.playTrack.mock.calls.length;
    resolveLookup(alt());
    await settle();

    expect(h.gp.queue.isEmpty).toBe(true);
    expect(h.player.playTrack.mock.calls.length).toBe(playsBefore);
    expect(h.autoplay).not.toHaveBeenCalled();
    expect(h.fetchChannel).not.toHaveBeenCalled();
    expect(ids(h)).toEqual(['t1']);

    await h.gp.destroy();
  });

  it.each([
    ['an alternative', true],
    ['no alternative', false],
  ])(
    'a /stop then /play during the lookup still plays the new track (%s)',
    async (_name, found) => {
      const { h, resolveLookup } = await stuckWithHeldLookup();
      await h.gp.stop();
      await settle();
      // Declined by `enqueue` while the end is being handled.
      await h.gp.enqueue([track('n1', 'New')]);
      expect(h.gp.isPlaying).toBe(false);
      resolveLookup(found ? alt() : null);
      await settle();

      expect(h.gp.isPlaying).toBe(true);
      expect(h.gp.queue.current?.identifier).toBe('n1');
      expect(played(h.player).at(-1)).toBe('encoded-n1');
      expect(played(h.player)).not.toContain('encoded-alt1');
      expect(h.fetchChannel).not.toHaveBeenCalled();
      await h.gp.destroy();
    },
  );

  it('a /skip during the lookup is honoured and the failed play is not a rejection', async () => {
    const { h, resolveLookup } = await stuckWithHeldLookup();
    await h.gp.skip();
    await settle();
    const playsBefore = h.player.playTrack.mock.calls.length;
    resolveLookup(alt());
    await settle();

    expect(ids(h)).toEqual(['t1']);
    expect(skippedFlags(h)).toEqual([false]);
    expect(h.gp.queue.current?.identifier).toBe('t2');
    expect(h.player.playTrack.mock.calls.length).toBe(playsBefore + 1);
    expect(played(h.player).at(-1)).toBe('encoded-t2');
    expect(h.fetchChannel).not.toHaveBeenCalled();
    await h.gp.destroy();
  });
});

describe('GuildPlayer source rescue never overrides the listener', () => {
  const recorded = (h: Harness): unknown[][] => h.store.recordHistory.mock.calls as unknown[][];
  const skippedFlags = (h: Harness): unknown[] =>
    recorded(h).map((call) => (call[3] as { skipped: boolean }).skipped);

  async function stuckPlaying(
    options: HarnessOptions = {},
  ): Promise<{ h: Harness; lookup: ReturnType<typeof vi.fn> }> {
    const lookup = vi.fn(() =>
      Promise.resolve<QueuedTrack | null>({ ...track('alt1', 'One (alt)'), source: 'soundcloud' }),
    );
    const h = harness({ ...options, onFindAlternative: lookup });
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two')]);
    h.player.emit('start', {});
    h.player.position = 5_000;
    h.player.emit('update', { state: { position: 5_000 } });
    // The stuck handler's own stop is answered by the user's action below.
    h.player.stopTrack.mockImplementationOnce(() => Promise.resolve());
    h.player.emit('stuck', { thresholdMs: 10_000 });
    h.fetchChannel.mockClear();
    return { h, lookup };
  }

  it('a /stop on a stuck track looks nothing up, posts nothing and leaves no stop flag', async () => {
    // Silent while the queue is built, so the enqueue's own refill adds nothing.
    const { h, lookup } = await stuckPlaying({ autoplayEnabled: true });
    h.autoplay.mockImplementation(() => Promise.resolve([track('a1', 'Auto', 'autoplay')]));
    await h.gp.stop();
    await settle();
    const playsBefore = h.player.playTrack.mock.calls.length;

    expect(lookup).not.toHaveBeenCalled();
    expect(h.fetchChannel).not.toHaveBeenCalled();
    expect(h.gp.queue.isEmpty).toBe(true);
    expect(h.gp.isPlaying).toBe(false);

    // The stop was consumed: a later natural drain still continues with autoplay.
    h.autoplay.mockClear();
    await h.gp.enqueue([track('n1', 'New')]);
    await settle();
    expect(h.player.playTrack.mock.calls.length).toBe(playsBefore + 1);
    h.autoplay.mockClear();
    endNaturally(h.player);
    await settle();
    expect(h.autoplay).toHaveBeenCalled();
    await h.gp.destroy();
  });

  it('a /stop on a stuck track then /play plays the new track once, with no notice', async () => {
    // Silent while the queue is built, so the enqueue's own refill adds nothing.
    const { h, lookup } = await stuckPlaying({ autoplayEnabled: true });
    h.autoplay.mockImplementation(() => Promise.resolve([track('a1', 'Auto', 'autoplay')]));
    // Hold the history write so the end is still being handled when /play lands.
    let release: () => void = () => undefined;
    h.store.recordHistory.mockImplementationOnce(
      () =>
        new Promise<undefined>((resolve) => {
          release = () => {
            resolve(undefined);
          };
        }),
    );
    await h.gp.stop();
    await h.gp.enqueue([track('n1', 'New')]);
    release();
    await settle();

    expect(lookup).not.toHaveBeenCalled();
    expect(h.fetchChannel).not.toHaveBeenCalled();
    expect(played(h.player).filter((id) => id === 'encoded-n1')).toHaveLength(1);
    expect(played(h.player)).not.toContain('encoded-alt1');
    expect(h.gp.queue.current?.identifier).toBe('n1');

    // The stop flag must not survive to cancel autoplay at the natural drain.
    h.autoplay.mockClear();
    endNaturally(h.player);
    await settle();
    expect(h.autoplay).toHaveBeenCalled();
    await h.gp.destroy();
  });

  it('a /skip on a stuck track advances without a rescue and records a real skip', async () => {
    const { h, lookup } = await stuckPlaying();
    await h.gp.skip();
    await settle();

    expect(lookup).not.toHaveBeenCalled();
    expect(h.fetchChannel).not.toHaveBeenCalled();
    expect(h.gp.queue.current?.identifier).toBe('t2');
    expect(played(h.player).at(-1)).toBe('encoded-t2');
    expect(played(h.player)).not.toContain('encoded-alt1');
    expect(skippedFlags(h)).toEqual([true]);
    await h.gp.destroy();
  });

  it('a stuck track nobody touched is still rescued', async () => {
    const { h, lookup } = await stuckPlaying();
    h.player.emit('end', { reason: 'stopped', track: lastPlayed(h.player) });
    await settle();

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(played(h.player).at(-1)).toBe('encoded-alt1');
    await h.gp.destroy();
  });

  it('a /skip issued while nothing played does not stop the next play being rescued', async () => {
    let releaseAutoplay: (picks: readonly QueuedTrack[]) => void = () => undefined;
    const lookup = vi.fn(() =>
      Promise.resolve<QueuedTrack | null>({ ...track('alt1', 'One (alt)'), source: 'soundcloud' }),
    );
    const h = harness({ autoplayEnabled: true, onFindAlternative: lookup });
    await h.gp.enqueue([track('t1', 'One')]);
    h.player.emit('start', {});
    await settle();
    // Only the drain-time request is held; the low-water refill above found nothing.
    h.autoplay.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseAutoplay = resolve;
        }),
    );
    endNaturally(h.player);
    await settle();
    expect(h.autoplay).toHaveBeenCalled();
    // The drain is waiting on autoplay; this skip has nothing to skip.
    await h.gp.skip();
    releaseAutoplay([track('a1', 'Auto', 'autoplay')]);
    await settle();
    expect(played(h.player).at(-1)).toBe('encoded-a1');

    h.player.emit('start', {});
    h.player.position = 4_000;
    h.player.emit('update', { state: { position: 4_000 } });
    h.player.emit('end', { reason: 'finished', track: lastPlayed(h.player) });
    await settle();

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(played(h.player).at(-1)).toBe('encoded-alt1');
    await h.gp.destroy();
  });

  it('a truncated track nobody touched is still rescued', async () => {
    const lookup = vi.fn(() =>
      Promise.resolve<QueuedTrack | null>({ ...track('alt1', 'One (alt)'), source: 'soundcloud' }),
    );
    const h = harness({ onFindAlternative: lookup });
    await h.gp.enqueue([track('t1', 'One'), track('t2', 'Two')]);
    h.player.emit('start', {});
    h.player.position = 4_000;
    h.player.emit('update', { state: { position: 4_000 } });
    h.player.emit('end', { reason: 'finished', track: lastPlayed(h.player) });
    await settle();

    expect(lookup).toHaveBeenCalledTimes(1);
    expect(played(h.player).at(-1)).toBe('encoded-alt1');
    await h.gp.destroy();
  });
});

describe('GuildPlayer ignores a start for a play that already ended', () => {
  const ignoredCauses = (): unknown[] =>
    info.mock.calls
      .map((call) => call[0] as { event?: string; cause?: string } | undefined)
      .filter((fields) => fields?.event === 'TRACK_START_IGNORED')
      .map((fields) => fields?.cause);

  it('drops a late start carrying the current token once /stop has ended the play', async () => {
    info.mockClear();
    const started = vi.fn<(id: string) => void>();
    const events: string[] = [];
    const h = harness({
      onTrackStarted: (_guildId, t) => {
        started(t.identifier);
      },
      onEvent: (type) => events.push(type),
    });
    await h.gp.enqueue([track('t1', 'One')]);
    const play = lastPlayed(h.player);
    h.player.emit('start', { track: play });
    await settle();
    await h.gp.stop();
    h.player.emit('end', { reason: 'stopped', track: play });
    await settle();
    expect(h.gp.isPlaying).toBe(false);

    started.mockClear();
    events.length = 0;
    const waiter = h.gp.whenTrackStarts(60_000);
    let resolved = false;
    void waiter.then(() => {
      resolved = true;
    });
    // The same token: only the end having been processed tells it is a straggler.
    h.player.emit('start', { track: play });
    await settle();

    expect(ignoredCauses()).toEqual(['play-already-ended']);
    expect(started).not.toHaveBeenCalled();
    expect(events).not.toContain('TRACK_START');
    expect(h.gp.isPlaying).toBe(false);
    expect(resolved).toBe(false);
    await h.gp.destroy();
  });

  it('drops a token-less late start after the play ended too', async () => {
    info.mockClear();
    const h = harness();
    await h.gp.enqueue([track('t1', 'One')]);
    const play = lastPlayed(h.player);
    h.player.emit('start', { track: play });
    await h.gp.stop();
    h.player.emit('end', { reason: 'stopped', track: play });
    await settle();

    h.player.emit('start', { track: { encoded: 'x', info: { identifier: 't1' } } });
    await settle();

    expect(ignoredCauses()).toEqual(['play-already-ended']);
    expect(h.gp.isPlaying).toBe(false);
    await h.gp.destroy();
  });

  it('still accepts the normal start of a live play', async () => {
    info.mockClear();
    const started = vi.fn<(id: string) => void>();
    const h = harness({
      onTrackStarted: (_guildId, t) => {
        started(t.identifier);
      },
    });
    await h.gp.enqueue([track('t1', 'One')]);
    h.player.emit('start', { track: lastPlayed(h.player) });
    await settle();

    expect(ignoredCauses()).toEqual([]);
    expect(started).toHaveBeenCalledWith('t1');
    expect(h.gp.isPlaying).toBe(true);
    await h.gp.destroy();
  });
});

describe('GuildPlayer explains a missing play token', () => {
  const missing = (): { event?: string; cause?: string }[] =>
    [...info.mock.calls, ...warn.mock.calls]
      .map((call) => call[0] as { event?: string; cause?: string })
      .filter((fields) => fields.event === 'PLAY_TOKEN_MISSING');
  const tokenless = (h: Harness): { encoded: string; info: { identifier: string } } => {
    const play = lastPlayed(h.player);
    return { encoded: play?.encoded ?? '', info: { identifier: play?.info.identifier ?? '' } };
  };

  it('logs at info, not warn, after Shoukaku replayed the player', async () => {
    info.mockClear();
    warn.mockClear();
    const h = harness();
    await h.gp.enqueue([track('t1', 'One')]);
    // Shoukaku node move (`moveOnDisconnect`): `Player.resume()` emits `resumed`.
    h.player.emit('resumed', h.player);
    h.player.emit('start', { track: tokenless(h) });
    await settle();

    expect(info.mock.calls.map((c) => (c[0] as { cause?: string }).cause)).toContain(
      'shoukaku-replay',
    );
    expect(warn).not.toHaveBeenCalledWith(
      expect.objectContaining({ event: 'PLAY_TOKEN_MISSING' }),
      expect.any(String),
    );
    expect(h.gp.isPlaying).toBe(true);

    // The replay did not spend the Lavalink-build warning: a later play whose
    // token is missing without any replay still gets it.
    await h.gp.enqueue([track('t2', 'Two')]);
    await h.gp.jumpTo(1);
    h.player.emit('start', { track: tokenless(h) });
    await settle();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'PLAY_TOKEN_MISSING', reason: 'start' }),
      expect.any(String),
    );
    await h.gp.destroy();
  });

  it('warns once as before when no replay happened', async () => {
    info.mockClear();
    warn.mockClear();
    const h = harness();
    await h.gp.enqueue([track('t1', 'One')]);
    h.player.emit('start', { track: tokenless(h) });
    h.player.emit('start', { track: tokenless(h) });
    await settle();

    expect(missing().map((fields) => fields.cause)).toEqual([undefined]);
    expect(warn).toHaveBeenCalledTimes(1);
    await h.gp.destroy();
  });
});

describe('GuildPlayer drain with autoplay: skip vs stop vs natural end', () => {
  /**
   * One started track in the queue and nothing else. The harness autoplay is
   * silent while the queue is built and the play is started quietly, so no
   * low-water refill is in flight; the test then arms the autoplay pick.
   */
  async function lastTrackPlaying(
    options: HarnessOptions = {},
  ): Promise<{ h: Harness; channel: FakeChannel }> {
    const h = harness({ autoplayEnabled: true, ...options });
    const channel = sendableChannel(h);
    await h.gp.enqueue([track('t1', 'Song One')]);
    h.player.startQuietly();
    await settle();
    h.autoplay.mockClear();
    h.autoplay.mockImplementation((_guildId, count) => Promise.resolve(picks(count)));
    return { h, channel };
  }

  it('a /skip of the last queued track still continues with autoplay', async () => {
    const { h, channel } = await lastTrackPlaying();
    expect(h.gp.hasListeners).toBe(true);

    await h.gp.skip();
    await settle();

    expect(h.autoplay).toHaveBeenCalledTimes(1);
    expect(played(h.player)).toEqual(['encoded-t1', 'encoded-auto-0']);
    expect(h.gp.queue.current?.identifier).toBe('auto-0');
    expect(countNotices(channel, 'Queue finished')).toBe(0);
    await h.gp.destroy();
  });

  it('a /stop of the last queued track requests no autoplay and plays nothing', async () => {
    const { h, channel } = await lastTrackPlaying();

    await h.gp.stop();
    await settle();

    expect(h.autoplay).not.toHaveBeenCalled();
    expect(played(h.player)).toEqual(['encoded-t1']);
    expect(h.gp.isPlaying).toBe(false);
    expect(h.gp.queue.isEmpty).toBe(true);
    expect(countNotices(channel, 'Queue finished')).toBe(0);
    await h.gp.destroy();
  });

  it('a natural end of the last queued track continues with autoplay', async () => {
    const { h, channel } = await lastTrackPlaying();

    endNaturally(h.player);
    await settle();

    expect(h.autoplay).toHaveBeenCalledTimes(1);
    expect(played(h.player)).toEqual(['encoded-t1', 'encoded-auto-0']);
    expect(h.gp.queue.current?.identifier).toBe('auto-0');
    expect(countNotices(channel, 'Queue finished')).toBe(0);
    await h.gp.destroy();
  });

  it('with autoplay off, a /skip of the last track asks for nothing and ends the queue', async () => {
    const { h, channel } = await lastTrackPlaying({ autoplayEnabled: false });

    await h.gp.skip();
    await settle();

    expect(h.autoplay).not.toHaveBeenCalled();
    expect(played(h.player)).toEqual(['encoded-t1']);
    expect(countNotices(channel, 'Queue finished. Add more with `/play`.')).toBe(1);
    await h.gp.destroy();
  });

  it('a /skip of the last track flagged stuck skips the rescue and continues with autoplay', async () => {
    const lookup = vi.fn(() =>
      Promise.resolve<QueuedTrack | null>({ ...track('alt1', 'One (alt)'), source: 'soundcloud' }),
    );
    const { h, channel } = await lastTrackPlaying({ onFindAlternative: lookup });
    h.player.position = 5_000;
    h.player.emit('update', { state: { position: 5_000 } });
    // The stuck handler's own stop is answered by the skip below.
    h.player.stopTrack.mockImplementationOnce(() => Promise.resolve());
    h.player.emit('stuck', { thresholdMs: 10_000 });

    await h.gp.skip();
    await settle();

    expect(lookup).not.toHaveBeenCalled();
    expect(h.autoplay).toHaveBeenCalledTimes(1);
    expect(played(h.player)).toEqual(['encoded-t1', 'encoded-auto-0']);
    expect(played(h.player)).not.toContain('encoded-alt1');
    expect(countNotices(channel, 'Queue finished')).toBe(0);
    await h.gp.destroy();
  });
});

/* ---------------------------------------------------------- name-only tracks */

describe('songs queued by name', () => {
  /** A song whose audio nobody has looked for yet. */
  const named = (id: string): QueuedTrack => ({ ...track(id, `Song ${id}`), encoded: '' });
  const names = (count: number): QueuedTrack[] =>
    Array.from({ length: count }, (_unused, index) => named(String(index + 1)));
  const found = (song: QueuedTrack): QueuedTrack => ({
    ...song,
    encoded: `encoded-${song.identifier}`,
  });

  /** Searches that answer only when the test says so. */
  function manualSearch() {
    const waiting = new Map<string, (result: QueuedTrack | null) => void>();
    const onResolvePending = vi.fn(
      (song: QueuedTrack) =>
        new Promise<QueuedTrack | null>((resolve) => {
          waiting.set(song.identifier, (result) => {
            waiting.delete(song.identifier);
            resolve(result);
          });
        }),
    );
    const answer = async (song: QueuedTrack, result: QueuedTrack | null = found(song)) => {
      const resolve = waiting.get(song.identifier);
      if (resolve === undefined) throw new Error(`No search running for ${song.title}`);
      resolve(result);
      await settle();
    };
    return { onResolvePending, answer, running: () => [...waiting.keys()] };
  }

  it('queues every name at once and plays the first after one search', async () => {
    const search = manualSearch();
    const { gp, player } = harness({ onResolvePending: search.onResolvePending });
    const songs = names(400);

    // Resolves while the search is still running.
    expect(await gp.enqueue(songs)).toEqual({ position: 0, startedPlayback: true });

    expect(gp.queue.tracks).toHaveLength(400);
    expect(search.running()).toEqual(['1']);
    expect(gp.isPlaying).toBe(true);
    expect(played(player)).toEqual([]);

    await search.answer(songs[0]!);
    expect(played(player)).toEqual(['encoded-1']);
  });

  it('prepares three songs ahead, one at a time, and no more', async () => {
    const search = manualSearch();
    const { gp, player } = harness({ onResolvePending: search.onResolvePending });
    const songs = names(10);
    await gp.enqueue(songs);
    await search.answer(songs[0]!);
    player.emit('start', {});
    await settle();

    for (const song of songs.slice(1, 4)) {
      expect(search.running()).toEqual([song.identifier]);
      await search.answer(song);
    }
    expect(search.running()).toEqual([]);

    // The next song starts without a search, and one more is prepared.
    endNaturally(player);
    await settle();
    expect(played(player)).toEqual(['encoded-1', 'encoded-2']);
    player.emit('start', {});
    await settle();
    expect(search.running()).toEqual(['5']);
  });

  it('stops searching when the queue is cleared or the bot leaves', async () => {
    const search = manualSearch();
    const { gp, player } = harness({ onResolvePending: search.onResolvePending });
    const songs = names(6);
    await gp.enqueue(songs);
    await search.answer(songs[0]!);
    player.emit('start', {});
    await settle();

    gp.clearUpcoming();
    await search.answer(songs[1]!);
    expect(search.running()).toEqual([]);

    await gp.enqueue([named('x'), named('y')]);
    await settle();
    expect(search.running()).toEqual(['x']);
    await gp.destroy();
    await search.answer(named('x'));
    expect(search.running()).toEqual([]);
  });

  it('plays nothing when stopped during the search', async () => {
    const search = manualSearch();
    const { gp, player } = harness({ onResolvePending: search.onResolvePending });
    const songs = names(3);
    await gp.enqueue(songs);
    await gp.stop();
    await search.answer(songs[0]!);
    expect(played(player)).toEqual([]);
    expect(gp.isPlaying).toBe(false);

    // The room still works afterwards.
    await gp.enqueue([track('a', 'A')]);
    expect(played(player)).toEqual(['encoded-a']);
  });

  it('skips a song that is still being searched for', async () => {
    const search = manualSearch();
    const { gp, player } = harness({ onResolvePending: search.onResolvePending });
    const songs = names(3);
    await gp.enqueue(songs);
    expect((await gp.skip())?.identifier).toBe('2');
    await search.answer(songs[0]!);
    expect(played(player)).toEqual([]);
    await search.answer(songs[1]!);
    expect(played(player)).toEqual(['encoded-2']);
  });

  it('keeps going after a jump whose old song ended during the search', async () => {
    const search = manualSearch();
    const { gp, player } = harness({ onResolvePending: search.onResolvePending });
    const target = named('target');
    await gp.enqueue([track('a', 'A'), track('b', 'B'), track('c', 'C'), track('d', 'D')]);
    await gp.enqueue([target, track('last', 'Last')]);
    player.emit('start', {});
    const oldPlay = lastPlayed(player);

    await gp.jumpTo(4);
    player.emit('end', { reason: 'finished', track: oldPlay });
    await settle();
    expect(played(player)).toEqual(['encoded-a']);

    await search.answer(target);
    expect(played(player)).toEqual(['encoded-a', 'encoded-target']);
    endNaturally(player);
    await settle();
    expect(played(player).at(-1)).toBe('encoded-last');
  });

  it('skips a song nobody has and plays the next', async () => {
    const { gp, player } = harness({
      onResolvePending: (song) => Promise.resolve(song.identifier === '1' ? null : found(song)),
    });
    await gp.enqueue(names(3));
    await settle();
    expect(played(player)).toEqual(['encoded-2']);
  });

  it('searches again at its turn for a song the look-ahead missed', async () => {
    let failing = true;
    const { gp, player } = harness({
      onResolvePending: (song) =>
        failing ? Promise.reject(new Error('Read timed out')) : Promise.resolve(found(song)),
    });
    await gp.enqueue([track('a', 'A'), named('1')]);
    player.emit('start', {});
    await settle();
    failing = false;
    endNaturally(player);
    await settle();
    expect(played(player)).toEqual(['encoded-a', 'encoded-1']);
  });

  it('stops after five misses in a row and keeps the rest of the queue', async () => {
    const onResolvePending = vi.fn(() => Promise.reject(new Error('Read timed out')));
    const { gp, player } = harness({ onResolvePending });
    await gp.enqueue(names(50));
    await settle(80);
    expect(onResolvePending).toHaveBeenCalledTimes(5);
    expect(gp.queue.tracks).toHaveLength(50);
    expect(gp.isPlaying).toBe(false);
    expect(played(player)).toEqual([]);
  });

  it('puts the audio in the right place after a shuffle', async () => {
    const search = manualSearch();
    const { gp, player } = harness({ onResolvePending: search.onResolvePending });
    const songs = names(8);
    await gp.enqueue(songs);
    await search.answer(songs[0]!);
    player.emit('start', {});
    await settle();
    gp.shuffle();
    await search.answer(songs[1]!);
    const ready = gp.queue.tracks.find((song) => song.identifier === '2');
    expect(ready?.encoded).toBe('encoded-2');
    expect(new Set(gp.queue.tracks.map((song) => song.identifier)).size).toBe(8);
  });
});
