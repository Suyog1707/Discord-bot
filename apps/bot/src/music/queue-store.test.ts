import type { PrismaClient } from '@discord-music/database';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { QueueStore } from './queue-store.js';
import { TrackQueue } from './track-queue.js';
import type { QueuedTrack } from './track.js';

const warn = vi.hoisted(() => vi.fn());
vi.mock('../lib/logger.js', () => {
  const fake = { warn, info: vi.fn(), debug: vi.fn(), error: vi.fn(), child: () => fake };
  return { getLogger: () => fake, logger: fake };
});

function track(
  id: string,
  requestedById: string,
  origin: 'user' | 'autoplay' = 'user',
): QueuedTrack {
  return {
    encoded: `enc-${id}`,
    identifier: id,
    title: `Song ${id}`,
    author: 'Artist',
    durationMs: 200_000,
    uri: null,
    artworkUrl: null,
    isStream: false,
    source: 'spotify',
    requestedById,
    requestedByName: origin === 'autoplay' ? 'Autoplay' : 'Someone',
    origin,
    ...(origin === 'autoplay' ? { autoplayKind: 'familiar' as const } : {}),
  };
}

/**
 * A fake Prisma that remembers what the store wrote, so a save can be read
 * back through `loadPersisted` — the round trip a restart actually performs.
 *
 * Rows are keyed by voice channel, exactly as the table now is: that is what
 * lets a test show two channels in one guild keeping separate queues.
 */
function fakePrisma() {
  const users = new Map([
    [
      '111111111111111111',
      { id: 'u-1', discordId: '111111111111111111', username: 'ann', globalName: 'Ann' },
    ],
    [
      '222222222222222222',
      { id: 'u-2', discordId: '222222222222222222', username: 'bob', globalName: null },
    ],
  ]);

  interface Row {
    row: Record<string, unknown>;
    tracks: Record<string, unknown>[];
  }
  /** voiceChannelId -> its stored queue. */
  const rows = new Map<string, Row>();
  const byId = (queueId: unknown): Row | undefined =>
    [...rows.values()].find((entry) => entry.row.id === queueId);

  const userOf = (rowId: unknown) => [...users.values()].find((user) => user.id === rowId);

  const tx = { deleteMany: vi.fn(), update: vi.fn(), createMany: vi.fn() };
  const prisma = {
    guild: { findUnique: vi.fn(() => Promise.resolve({ id: 'g-1' })) },
    user: {
      findMany: vi.fn(({ where }: { where: { discordId: { in: string[] } } }) =>
        Promise.resolve(
          where.discordId.in.flatMap((id) => {
            const user = users.get(id);
            return user === undefined ? [] : [{ id: user.id, discordId: user.discordId }];
          }),
        ),
      ),
    },
    queue: {
      upsert: vi.fn(
        ({
          where,
        }: {
          where: { guildId_voiceChannelId: { guildId: string; voiceChannelId: string } };
        }) => {
          const { voiceChannelId } = where.guildId_voiceChannelId;
          const existing = rows.get(voiceChannelId);
          if (existing !== undefined) return Promise.resolve({ id: existing.row.id });
          const row: Row = {
            row: {
              id: `q-${voiceChannelId}`,
              currentIndex: 0,
              loopMode: 'OFF',
              volume: 100,
              voiceChannelId,
              textChannelId: null,
              listenerId: null,
              updatedAt: new Date(),
            },
            tracks: [],
          };
          rows.set(voiceChannelId, row);
          return Promise.resolve({ id: row.row.id });
        },
      ),
      update: vi.fn((args: { where: { id: string }; data: Record<string, unknown> }) => {
        const entry = byId(args.where.id);
        if (entry !== undefined) {
          entry.row = { ...entry.row, ...args.data, updatedAt: new Date() };
        }
        return tx.update;
      }),
      findFirst: vi.fn(({ where }: { where: { voiceChannelId: string } }) => {
        const entry = rows.get(where.voiceChannelId);
        if (entry === undefined) return Promise.resolve(null);
        return Promise.resolve({
          ...entry.row,
          listener:
            entry.row.listenerId === null
              ? null
              : { discordId: userOf(entry.row.listenerId)?.discordId },
          tracks: entry.tracks.map((row) => ({
            ...row,
            requestedBy:
              row.requestedById === null
                ? null
                : (() => {
                    const user = userOf(row.requestedById);
                    return user === undefined
                      ? null
                      : {
                          discordId: user.discordId,
                          username: user.username,
                          globalName: user.globalName,
                        };
                  })(),
          })),
        });
      }),
    },
    queueTrack: {
      deleteMany: vi.fn((args: { where: { queueId: string } }) => {
        const entry = byId(args.where.queueId);
        if (entry !== undefined) entry.tracks = [];
        return tx.deleteMany;
      }),
      createMany: vi.fn((args: { data: Record<string, unknown>[] }) => {
        for (const row of args.data) {
          const entry = byId(row.queueId);
          if (entry !== undefined) entry.tracks.push({ ...row, playbackSource: null });
        }
        return tx.createMany;
      }),
    },
    $transaction: vi.fn(() => Promise.resolve([])),
  };
  return prisma as unknown as PrismaClient;
}

/** The debounced save, flushed by advancing the fake clock past its window. */
async function save(
  store: QueueStore,
  queue: TrackQueue,
  listenerId: string | null,
  voiceChannelId = 'v',
): Promise<void> {
  store.scheduleSave('guild', queue, {
    volume: 100,
    paused: false,
    voiceChannelId,
    textChannelId: 't',
    listenerId,
  });
  await vi.advanceTimersByTimeAsync(2_000);
}

describe('QueueStore — listener identity survives a save/restore round trip', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('writes the requester, origin, cadence kind and listener, and reads them back', async () => {
    const prisma = fakePrisma();
    const store = new QueueStore(prisma);
    const queue = new TrackQueue();
    queue.add([
      track('a', '111111111111111111'),
      track('b', '222222222222222222'),
      track('c', '0', 'autoplay'),
    ]);
    queue.advance();

    await save(store, queue, '111111111111111111');

    const persisted = await store.loadPersisted('guild', 'v');
    expect(persisted).not.toBeNull();
    if (persisted === null) return;
    expect(persisted.listenerId).toBe('111111111111111111');
    expect(persisted.tracks.map((entry) => entry.requestedById)).toEqual([
      '111111111111111111',
      '222222222222222222',
      '0',
    ]);
    expect(persisted.tracks.map((entry) => entry.requestedByName)).toEqual([
      'Ann',
      'bob',
      'Autoplay',
    ]);
    expect(persisted.tracks.map((entry) => entry.origin)).toEqual(['user', 'user', 'autoplay']);
    expect(persisted.tracks[2]?.autoplayKind).toBe('familiar');
  });

  it('leaves a requester the database has never met unattributed rather than failing the save', async () => {
    const prisma = fakePrisma();
    const store = new QueueStore(prisma);
    const queue = new TrackQueue();
    queue.add([track('a', '999999999999999999')]);

    await save(store, queue, '999999999999999999');
    const persisted = await store.loadPersisted('guild', 'v');

    expect(persisted?.listenerId).toBeNull();
    expect(persisted?.tracks[0]?.requestedByName).toBe('Restored');
  });
});

describe('QueueStore — one queue per voice channel', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps two channels of one guild apart instead of overwriting', async () => {
    const prisma = fakePrisma();
    const store = new QueueStore(prisma);

    const roomOne = new TrackQueue();
    roomOne.add([track('a', '111111111111111111'), track('b', '111111111111111111')]);
    await save(store, roomOne, '111111111111111111', 'vc-1');

    // The bot moves: the second room saves over the top of the first, which
    // is precisely what used to destroy it.
    const roomTwo = new TrackQueue();
    roomTwo.add([track('z', '222222222222222222')]);
    await save(store, roomTwo, '222222222222222222', 'vc-2');

    const one = await store.loadPersisted('guild', 'vc-1');
    const two = await store.loadPersisted('guild', 'vc-2');

    expect(one?.tracks.map((entry) => entry.identifier)).toEqual(['a', 'b']);
    expect(one?.listenerId).toBe('111111111111111111');
    expect(two?.tracks.map((entry) => entry.identifier)).toEqual(['z']);
    expect(two?.listenerId).toBe('222222222222222222');
  });

  it('reports nothing for a channel the bot has never played in', async () => {
    const store = new QueueStore(fakePrisma());

    expect(await store.loadPersisted('guild', 'vc-never')).toBeNull();
  });

  it("does not let one channel's pending save cancel another's", async () => {
    const prisma = fakePrisma();
    const store = new QueueStore(prisma);

    const roomOne = new TrackQueue();
    roomOne.add([track('a', '111111111111111111')]);
    const roomTwo = new TrackQueue();
    roomTwo.add([track('z', '222222222222222222')]);

    // Both scheduled inside one debounce window — the bot leaving vc-1 and
    // arriving in vc-2 is exactly this shape.
    store.scheduleSave('guild', roomOne, {
      volume: 100,
      paused: false,
      voiceChannelId: 'vc-1',
      textChannelId: 't',
      listenerId: null,
    });
    store.scheduleSave('guild', roomTwo, {
      volume: 100,
      paused: false,
      voiceChannelId: 'vc-2',
      textChannelId: 't',
      listenerId: null,
    });
    await vi.advanceTimersByTimeAsync(2_000);

    expect((await store.loadPersisted('guild', 'vc-1'))?.tracks).toHaveLength(1);
    expect((await store.loadPersisted('guild', 'vc-2'))?.tracks).toHaveLength(1);
  });
});

describe('QueueStore — flushing an emptied queue (user /disconnect)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('leaves nothing restorable, and a pending debounced save cannot bring it back', async () => {
    const store = new QueueStore(fakePrisma());
    const queue = new TrackQueue();
    queue.add([track('a', '111111111111111111')]);
    await save(store, queue, null, 'vc-1');
    expect(await store.loadPersisted('guild', 'vc-1')).not.toBeNull();

    // A mutation just before the leave leaves a save pending...
    store.scheduleSave('guild', queue, {
      volume: 100,
      paused: false,
      voiceChannelId: 'vc-1',
      textChannelId: 't',
      listenerId: null,
    });
    // ...which the empty flush must cancel rather than race.
    queue.reset();
    await store.flush('guild', queue, false, null, { voiceChannelId: 'vc-1', textChannelId: 't' });
    await vi.advanceTimersByTimeAsync(5_000);

    expect(await store.loadPersisted('guild', 'vc-1')).toBeNull();
  });
});

describe('QueueStore.recordHistory when the guild row is missing', () => {
  it('writes nothing and warns, naming the guild', async () => {
    const prisma = fakePrisma();
    (prisma.guild.findUnique as unknown as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    const create = vi.fn();
    (prisma as unknown as { songHistory: { create: typeof create } }).songHistory = { create };
    warn.mockClear();

    await new QueueStore(prisma).recordHistory(
      'guild-x',
      'vc-1',
      track('a', '111111111111111111'),
      {
        playedMs: 1000,
        skipped: false,
      },
    );

    expect(create).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'HISTORY_SKIPPED', guildId: 'guild-x' }),
      'History write skipped: guild row missing',
    );
  });
});

/**
 * A Prisma whose `$transaction` commits only when the test says so, and which
 * records the track count of each commit in order — the DB's final state is
 * the last entry.
 */
function controllablePrisma() {
  interface Pending {
    readonly trackCount: number;
    readonly resolve: () => void;
    readonly reject: (error: Error) => void;
  }
  const started: Pending[] = [];
  const committed: number[] = [];
  const op = (trackCount: number) => ({ trackCount });
  const prisma = {
    guild: { findUnique: vi.fn(() => Promise.resolve({ id: 'g-1' })) },
    user: { findMany: vi.fn(() => Promise.resolve([])) },
    queue: {
      upsert: vi.fn(
        ({ where }: { where: { guildId_voiceChannelId: { voiceChannelId: string } } }) =>
          Promise.resolve({ id: `q-${where.guildId_voiceChannelId.voiceChannelId}` }),
      ),
      update: vi.fn(() => op(0)),
    },
    queueTrack: {
      deleteMany: vi.fn(() => op(0)),
      createMany: vi.fn((args: { data: unknown[] }) => op(args.data.length)),
    },
    $transaction: vi.fn((ops: { trackCount: number }[]) => {
      const trackCount = ops.reduce((sum, entry) => sum + entry.trackCount, 0);
      return new Promise<void>((resolve, reject) => {
        started.push({
          trackCount,
          resolve: () => {
            committed.push(trackCount);
            resolve();
          },
          reject,
        });
      });
    }),
  };
  return { prisma: prisma as unknown as PrismaClient, started, committed };
}

/** Let queued promise callbacks run without moving the fake clock. */
async function settle(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

function stateFor(voiceChannelId: string) {
  return { volume: 100, paused: false, voiceChannelId, textChannelId: 't', listenerId: null };
}

describe('QueueStore — saves for one room are ordered, last writer wins', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('ends on the empty queue when /stop flushes while a debounced save is mid-write', async () => {
    const { prisma, started, committed } = controllablePrisma();
    const store = new QueueStore(prisma);
    const queue = new TrackQueue();
    queue.add([track('a', '1'), track('b', '1')]);

    store.scheduleSave('guild', queue, stateFor('vc'));
    await vi.advanceTimersByTimeAsync(2_000);
    // The debounced write is now inside its transaction, uncommitted.
    expect(started).toHaveLength(1);

    queue.reset();
    let flushed = false;
    const flush = store
      .flush('guild', queue, false, null, { voiceChannelId: 'vc', textChannelId: 't' })
      .then(() => {
        flushed = true;
      });
    await settle();
    // The empty write must not start until the older one has finished.
    expect(started).toHaveLength(1);

    started[0]?.resolve();
    await settle();
    expect(started).toHaveLength(2);
    started[1]?.resolve();
    await flush;

    expect(flushed).toBe(true);
    expect(committed).toEqual([2, 0]);
  });

  it('does not resolve flush until its own write has committed', async () => {
    const { prisma, started, committed } = controllablePrisma();
    const store = new QueueStore(prisma);
    const queue = new TrackQueue();
    queue.add([track('a', '1')]);

    let done = false;
    const flush = store
      .flush('guild', queue, false, null, { voiceChannelId: 'vc', textChannelId: 't' })
      .then(() => {
        done = true;
      });
    await settle();
    expect(started).toHaveLength(1);
    expect(done).toBe(false);

    started[0]?.resolve();
    await flush;
    expect(done).toBe(true);
    expect(committed).toEqual([1]);
  });

  it('drops a queued save that a newer snapshot has superseded', async () => {
    const { prisma, started, committed } = controllablePrisma();
    const store = new QueueStore(prisma);
    const queue = new TrackQueue();
    queue.add([track('a', '1')]);

    store.scheduleSave('guild', queue, stateFor('vc'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(started).toHaveLength(1);

    // A second debounced save queues behind the in-flight one...
    queue.add([track('b', '1')]);
    store.scheduleSave('guild', queue, stateFor('vc'));
    await vi.advanceTimersByTimeAsync(2_000);
    // ...and is replaced before it starts by the flush of an empty queue.
    queue.reset();
    const flush = store.flush('guild', queue, false, null, {
      voiceChannelId: 'vc',
      textChannelId: 't',
    });

    started[0]?.resolve();
    await settle();
    expect(started).toHaveLength(2);
    started[1]?.resolve();
    await flush;
    await settle();

    expect(started).toHaveLength(2);
    expect(committed).toEqual([1, 0]);
  });

  it('does not let a save scheduled behind an in-flight write drop a queued flush', async () => {
    const { prisma, started, committed } = controllablePrisma();
    const store = new QueueStore(prisma);
    const queue = new TrackQueue();
    queue.add([track('a', '1'), track('b', '1')]);

    // A: the debounced write, in flight.
    store.scheduleSave('guild', queue, stateFor('vc'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(started).toHaveLength(1);

    // B: the empty flush, queued behind A.
    queue.reset();
    let flushed = false;
    const flush = store
      .flush('guild', queue, false, null, { voiceChannelId: 'vc', textChannelId: 't' })
      .then(() => {
        flushed = true;
      });

    // C: a later mutation schedules a save before A commits.
    queue.add([track('c', '1')]);
    store.scheduleSave('guild', queue, stateFor('vc'));

    started[0]?.resolve();
    await settle();
    // B must still run; C's timer has not fired yet.
    expect(started).toHaveLength(2);
    started[1]?.resolve();
    await flush;
    expect(flushed).toBe(true);
    expect(committed).toEqual([2, 0]);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(started).toHaveLength(3);
    started[2]?.resolve();
    await settle();
    expect(committed).toEqual([2, 0, 1]);
  });

  it('lets a later save through after an earlier one failed', async () => {
    const { prisma, started, committed } = controllablePrisma();
    const store = new QueueStore(prisma);
    const queue = new TrackQueue();
    queue.add([track('a', '1')]);
    warn.mockClear();

    store.scheduleSave('guild', queue, stateFor('vc'));
    await vi.advanceTimersByTimeAsync(2_000);
    const flush = store.flush('guild', queue, false, null, {
      voiceChannelId: 'vc',
      textChannelId: 't',
    });

    started[0]?.reject(new Error('db down'));
    await settle();
    expect(warn).toHaveBeenCalledWith(expect.anything(), 'Queue persistence failed');
    expect(started).toHaveLength(2);
    started[1]?.resolve();
    await flush;

    expect(committed).toEqual([1]);
  });

  it('does not make one room wait for another', async () => {
    const { prisma, started } = controllablePrisma();
    const store = new QueueStore(prisma);
    const queue = new TrackQueue();
    queue.add([track('a', '1')]);

    store.scheduleSave('guild', queue, stateFor('vc-1'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect(started).toHaveLength(1);

    const other = store.flush('guild', queue, false, null, {
      voiceChannelId: 'vc-2',
      textChannelId: 't',
    });
    await settle();
    // vc-2 started although vc-1's write is still uncommitted.
    expect(started).toHaveLength(2);

    started[1]?.resolve();
    await other;
    started[0]?.resolve();
    await settle();
  });
});
