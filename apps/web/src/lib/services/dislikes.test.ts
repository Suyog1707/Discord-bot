import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as DatabaseModule from '@discord-music/database';
import {
  decodePlayerCommand,
  PLAYER_COMMAND_CHANNEL,
  ValidationError,
} from '@discord-music/shared';

/** A `disliked_tracks` row, as the fake below stores it. */
interface FakeRow {
  readonly id: string;
  readonly userId: string;
  readonly trackKey: string;
  readonly title: string;
  readonly author: string;
  readonly isrc: string | null;
  readonly source: string;
  readonly createdAt: Date;
}

interface DeleteManyArgs {
  readonly where: {
    readonly user: { readonly discordId: string };
    readonly trackKey: { readonly in: readonly string[] };
  };
}

/**
 * A `PrismaClient` stand-in for `disliked_tracks`.
 *
 * The bulk-delete logic under test is *made of* query shapes (the ownership
 * `where`, the chunk size), so mocking the database function away would leave
 * nothing to assert. Paging is SQL and is tested against PostgreSQL in
 * `history.integration.test.ts`.
 */
const store = {
  rows: [] as FakeRow[],
  /** `userId` → Discord snowflake, standing in for the `User` relation. */
  owners: new Map<string, string>(),
};

function ownedBy(discordId: string): FakeRow[] {
  return store.rows.filter((row) => store.owners.get(row.userId) === discordId);
}

const deleteMany = vi.fn((args: DeleteManyArgs): Promise<{ count: number }> => {
  const keys = new Set(args.where.trackKey.in);
  const doomed = ownedBy(args.where.user.discordId).filter((row) => keys.has(row.trackKey));
  store.rows = store.rows.filter((row) => !doomed.includes(row));
  return Promise.resolve({ count: doomed.length });
});

const db = { dislikedTrack: { deleteMany } };

const publish = vi.fn<(channel: string, payload: string) => Promise<number>>();
let redis: { publish: typeof publish } | undefined = { publish };

vi.mock('@/lib/db', () => ({ getDb: () => db }));
vi.mock('@/lib/redis', () => ({ getRedis: () => redis }));
vi.mock('@/lib/logger', () => ({ getLogger: () => ({ warn: vi.fn(), info: vi.fn() }) }));

// Hoisted so the module factory below — which vitest lifts above every import —
// can hand back the very spies the assertions read.
const domain = vi.hoisted(() => ({
  addDislike: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
  removeDislike: vi.fn<(...args: unknown[]) => Promise<boolean>>(),
  listDislikes: vi.fn<(...args: unknown[]) => Promise<unknown>>(),
}));

// Only the single-row helpers are stubbed. `removeDislikes` stays real and runs
// against the fake client above, because its behaviour *is* the query it builds.
vi.mock('@discord-music/database', async (importOriginal) => ({
  ...(await importOriginal<typeof DatabaseModule>()),
  ...domain,
}));

const { addDislike, removeDislike, listDislikes: listDislikeRows } = domain;

const { addDislikeForUser, listDislikes, removeDislikeForUser, removeDislikesForUser } =
  await import('./dislikes');

const USER = { id: 'user-1', discordId: '123456789012345678', username: 'listener' };
const OTHER = { discordId: '222222222222222222' };
const GUILD_ID = '987654321098765432';
/** The live half of a dislike acts on one room, so both ids travel together. */
const VOICE_ID = '876543210987654321';

/** Seed `total` rows for a listener, oldest first, one minute apart. */
function seed(discordId: string, total: number, prefix = 'row'): void {
  const userId = `user-${discordId}`;
  store.owners.set(userId, discordId);
  for (let index = 0; index < total; index += 1) {
    store.rows.push({
      id: `${prefix}-${String(index).padStart(3, '0')}`,
      userId,
      trackKey: `artist::song-${String(index)}`,
      title: `Song ${String(index)}`,
      author: 'Artist',
      isrc: null,
      source: 'button',
      createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)),
    });
  }
}

/** The single command this test published, decoded through the shared schema. */
function publishedCommand() {
  expect(publish).toHaveBeenCalledTimes(1);
  const [channel, payload] = publish.mock.calls[0] as [string, string];
  expect(channel).toBe(PLAYER_COMMAND_CHANNEL);
  return decodePlayerCommand(payload);
}

beforeEach(() => {
  vi.clearAllMocks();
  store.rows = [];
  store.owners = new Map<string, string>();
  redis = { publish };
  publish.mockResolvedValue(1);
  addDislike.mockResolvedValue({ added: true, trackKey: 'artist::song' });
  removeDislike.mockResolvedValue(true);
  listDislikeRows.mockResolvedValue([]);
});

describe('addDislikeForUser', () => {
  it('persists through the shared domain, as a dashboard-sourced dislike', async () => {
    const result = await addDislikeForUser(USER, { title: 'Song', author: 'Artist' });

    expect(addDislike).toHaveBeenCalledWith(
      db,
      USER.discordId,
      USER.username,
      { title: 'Song', author: 'Artist' },
      'dashboard',
    );
    expect(result).toEqual({ added: true, trackKey: 'artist::song' });
  });

  it('publishes the dislike command when a guild is named', async () => {
    await addDislikeForUser(USER, {
      title: 'Song',
      author: 'Artist',
      guildId: GUILD_ID,
      voiceChannelId: VOICE_ID,
      skipIfPlaying: true,
    });

    // The stored key wins over anything the client sent: the row is the truth.
    expect(publishedCommand()).toEqual({
      action: 'dislike',
      guildId: GUILD_ID,
      voiceChannelId: VOICE_ID,
      issuedBy: USER.discordId,
      trackKey: 'artist::song',
      skipIfPlaying: true,
    });
  });

  it('stays silent when no guild is named', async () => {
    await addDislikeForUser(USER, { title: 'Song', author: 'Artist' });
    expect(publish).not.toHaveBeenCalled();
  });

  it('does not throw when Redis is absent — the row is the dislike', async () => {
    redis = undefined;

    await expect(
      addDislikeForUser(USER, {
        title: 'Song',
        author: 'Artist',
        guildId: GUILD_ID,
        voiceChannelId: VOICE_ID,
      }),
    ).resolves.toEqual({ added: true, trackKey: 'artist::song' });
  });

  it('does not throw when the publish itself fails', async () => {
    publish.mockRejectedValue(new Error('no bot listening'));

    await expect(
      addDislikeForUser(USER, {
        title: 'Song',
        author: 'Artist',
        guildId: GUILD_ID,
        voiceChannelId: VOICE_ID,
      }),
    ).resolves.toEqual({ added: true, trackKey: 'artist::song' });
    expect(addDislike).toHaveBeenCalledOnce();
  });

  it('rejects a body with no title', async () => {
    await expect(addDislikeForUser(USER, { title: '', author: 'Artist' })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(addDislike).not.toHaveBeenCalled();
  });
});

describe('removeDislikeForUser', () => {
  it('removes the row and tells the named guild to forget it', async () => {
    await expect(removeDislikeForUser(USER, 'artist::song', GUILD_ID, VOICE_ID)).resolves.toBe(
      true,
    );

    expect(removeDislike).toHaveBeenCalledWith(db, USER.discordId, 'artist::song');
    expect(publishedCommand()).toEqual({
      action: 'undislike',
      guildId: GUILD_ID,
      voiceChannelId: VOICE_ID,
      issuedBy: USER.discordId,
      trackKey: 'artist::song',
    });
  });

  it('publishes nothing when the key was not this listener’s to remove', async () => {
    removeDislike.mockResolvedValue(false);

    await expect(removeDislikeForUser(USER, 'artist::song', GUILD_ID, VOICE_ID)).resolves.toBe(
      false,
    );
    expect(publish).not.toHaveBeenCalled();
  });
});

describe('listDislikes', () => {
  it('maps rows to views, dropping the internal ids', async () => {
    const createdAt = new Date('2026-01-02T03:04:05.000Z');
    listDislikeRows.mockResolvedValue([
      {
        id: 'row-1',
        userId: 'user-1',
        trackKey: 'artist::song',
        title: 'Song',
        author: 'Artist',
        isrc: 'USABC1234567',
        source: 'button',
        createdAt,
      },
    ]);

    await expect(listDislikes(USER)).resolves.toEqual([
      {
        trackKey: 'artist::song',
        title: 'Song',
        author: 'Artist',
        isrc: 'USABC1234567',
        source: 'button',
        createdAt,
      },
    ]);
    expect(listDislikeRows).toHaveBeenCalledWith(db, USER.discordId, 100);
  });
});

describe('removeDislikesForUser', () => {
  it('deletes only this listener’s rows', async () => {
    seed(USER.discordId, 2);
    seed(OTHER.discordId, 2, 'other');

    await expect(removeDislikesForUser(USER, ['artist::song-0', 'artist::song-1'])).resolves.toBe(
      2,
    );

    expect(deleteMany.mock.calls[0]?.[0].where.user).toEqual({ discordId: USER.discordId });
    // The other listener disliked the very same songs and keeps them.
    expect(store.rows.map((row) => row.id)).toEqual(['other-000', 'other-001']);
  });

  it('chunks a purge larger than one statement should carry', async () => {
    seed(USER.discordId, 250);
    const keys = Array.from({ length: 250 }, (_, index) => `artist::song-${String(index)}`);

    await expect(removeDislikesForUser(USER, keys)).resolves.toBe(250);

    expect(deleteMany).toHaveBeenCalledTimes(2);
    expect(deleteMany.mock.calls[0]?.[0].where.trackKey.in).toHaveLength(200);
    expect(deleteMany.mock.calls[1]?.[0].where.trackKey.in).toHaveLength(50);
  });

  it('does not query at all for an empty selection', async () => {
    await expect(removeDislikesForUser(USER, [], GUILD_ID, VOICE_ID)).resolves.toBe(0);

    expect(deleteMany).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
  });

  it('tells a live player about a small removal, key by key', async () => {
    seed(USER.discordId, 3);

    await expect(
      removeDislikesForUser(USER, ['artist::song-0', 'artist::song-1'], GUILD_ID, VOICE_ID),
    ).resolves.toBe(2);

    expect(publish).toHaveBeenCalledTimes(2);
    const commands = publish.mock.calls.map(([, payload]) => decodePlayerCommand(payload));
    expect(commands).toEqual([
      {
        action: 'undislike',
        guildId: GUILD_ID,
        voiceChannelId: VOICE_ID,
        issuedBy: USER.discordId,
        trackKey: 'artist::song-0',
      },
      {
        action: 'undislike',
        guildId: GUILD_ID,
        voiceChannelId: VOICE_ID,
        issuedBy: USER.discordId,
        trackKey: 'artist::song-1',
      },
    ]);
  });

  it('stays quiet for a bulk purge — the planner re-reads the database', async () => {
    seed(USER.discordId, 50);
    const keys = Array.from({ length: 50 }, (_, index) => `artist::song-${String(index)}`);

    await expect(removeDislikesForUser(USER, keys, GUILD_ID, VOICE_ID)).resolves.toBe(50);

    expect(publish).not.toHaveBeenCalled();
  });

  it('publishes nothing when none of the keys were this listener’s', async () => {
    seed(OTHER.discordId, 2, 'other');

    await expect(removeDislikesForUser(USER, ['artist::song-0'], GUILD_ID, VOICE_ID)).resolves.toBe(
      0,
    );
    expect(publish).not.toHaveBeenCalled();
  });
});
