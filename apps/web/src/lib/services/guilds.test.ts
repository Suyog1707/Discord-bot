// @vitest-environment node
import { decodePlayerCommand, ForbiddenError } from '@discord-music/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const GUILD = '300000000000000000';
const ROOMS = ['400000000000000001', '400000000000000002'];
const DJS = ['500000000000000001', '500000000000000002', '500000000000000003'];

const mocks = vi.hoisted(() => ({
  managed: vi.fn(),
  publish: vi.fn<(channel: string, message: string) => Promise<number>>(),
  live: vi.fn(),
  findSettings: vi.fn(),
  upsertSettings: vi.fn(),
  queues: vi.fn(),
  tracks: vi.fn(),
  trackCounts: vi.fn(),
  users: vi.fn(),
  listRoles: vi.fn(),
  searchMembers: vi.fn(),
  lookUp: vi.fn(),
}));

vi.mock('@/lib/authz', () => ({ requireManagedGuild: mocks.managed }));
vi.mock('@/lib/db', () => ({
  getDb: () => ({
    guildSettings: { findUnique: mocks.findSettings, upsert: mocks.upsertSettings },
    queue: { findMany: mocks.queues },
    queueTrack: { findMany: mocks.tracks, groupBy: mocks.trackCounts },
    user: { findMany: mocks.users },
    playerBot: { findMany: () => Promise.resolve([]) },
    guildBot: { findMany: () => Promise.resolve([]) },
  }),
}));
vi.mock('@/lib/discord/api', () => ({ fetchManageableGuilds: vi.fn() }));
vi.mock('@/lib/discord/guild-lookup', () => ({
  listGuildRoles: mocks.listRoles,
  searchGuildMembers: mocks.searchMembers,
  lookUpGuildMembers: mocks.lookUp,
}));
vi.mock('@/lib/redis', () => ({ getRedis: () => ({ publish: mocks.publish }) }));
vi.mock('@/lib/services/rooms', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  liveRoomIds: mocks.live,
}));

import {
  getServerDetail,
  listServerRoles,
  nameSavedDjs,
  searchServerMembers,
  updateGuildSettings,
} from './guilds';

const stored = { defaultVolume: 180, djUserIds: [] as string[] };

const queue = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `q${String(n)}`,
  guildId: 'guild',
  voiceChannelId: `v${String(n)}`,
  paused: false,
  volume: 100,
  loopMode: 'OFF',
  currentIndex: 0,
  updatedAt: new Date(n * 1000),
  ...extra,
});

beforeEach(() => {
  mocks.managed.mockReset().mockResolvedValue({
    guild: { id: 'guild', discordId: GUILD },
    summary: { name: 'Server', icon: null },
  });
  mocks.publish.mockReset().mockResolvedValue(1);
  mocks.live.mockReset().mockResolvedValue(new Set());
  mocks.findSettings.mockReset().mockResolvedValue(stored);
  mocks.upsertSettings.mockReset().mockResolvedValue(stored);
  mocks.queues.mockReset().mockResolvedValue([]);
  mocks.tracks.mockReset().mockResolvedValue([]);
  mocks.trackCounts.mockReset().mockResolvedValue([]);
  mocks.users.mockReset().mockResolvedValue([]);
  mocks.listRoles.mockReset().mockResolvedValue([]);
  mocks.searchMembers.mockReset().mockResolvedValue([]);
  mocks.lookUp.mockReset().mockResolvedValue([]);
});

describe('the permission check', () => {
  it.each([
    ['listServerRoles', () => listServerRoles('user', GUILD)],
    ['searchServerMembers', () => searchServerMembers('user', GUILD, '')],
    ['getServerDetail', () => getServerDetail('user', GUILD)],
    ['nameSavedDjs', () => nameSavedDjs('user', GUILD)],
    ['updateGuildSettings', () => updateGuildSettings('user', GUILD, { nope: 1 })],
  ])('comes before anything else in %s', async (_name, call) => {
    mocks.managed.mockRejectedValue(new ForbiddenError('no'));
    await expect(call()).rejects.toMatchObject({ statusCode: 403 });
    for (const [name, mock] of Object.entries(mocks)) {
      if (name !== 'managed') expect(mock, name).not.toHaveBeenCalled();
    }
  });
});

describe('searchServerMembers', () => {
  it('trims the search', async () => {
    await searchServerMembers('user', GUILD, '  ann ');
    expect(mocks.searchMembers).toHaveBeenCalledWith(GUILD, 'ann');
  });

  it.each([null, undefined, 7, '', '   ', 'a'.repeat(33)])('refuses %j', async (query) => {
    await expect(searchServerMembers('user', GUILD, query)).rejects.toMatchObject({
      statusCode: 400,
    });
    expect(mocks.searchMembers).not.toHaveBeenCalled();
  });
});

describe('getServerDetail', () => {
  it('writes settings only when there are none, and returns the raw volume', async () => {
    await expect(getServerDetail('user', GUILD)).resolves.toMatchObject({
      settings: { defaultVolume: 180 },
      rooms: [],
      djUsers: [],
    });
    expect(mocks.upsertSettings).not.toHaveBeenCalled();
    expect(mocks.tracks).not.toHaveBeenCalled();
    expect(mocks.trackCounts).not.toHaveBeenCalled();
    expect(mocks.users).not.toHaveBeenCalled();

    mocks.findSettings.mockResolvedValue(null);
    await getServerDetail('user', GUILD);
    expect(mocks.upsertSettings).toHaveBeenCalledTimes(1);
  });

  it('names a DJ only if they have played something in this server', async () => {
    mocks.findSettings.mockResolvedValue({ ...stored, djUserIds: DJS });
    mocks.users.mockResolvedValue([
      { discordId: DJS[2], username: 'cee', globalName: null, avatar: null },
      { discordId: DJS[0], username: 'ay', globalName: 'Ay', avatar: 'https://cdn/a.png' },
    ]);

    const detail = await getServerDetail('user', GUILD);

    expect(detail.djUsers).toStrictEqual([
      { id: DJS[0], name: 'Ay', avatar: 'https://cdn/a.png' },
      { id: DJS[1], name: null, avatar: null },
      { id: DJS[2], name: 'cee', avatar: null },
    ]);
    expect(mocks.users.mock.calls[0]?.[0]).toMatchObject({
      where: { discordId: { in: DJS }, songHistory: { some: { guildId: 'guild' } } },
    });
  });

  it('returns every room in one track query, newest first, numbered by creation', async () => {
    const all = Array.from({ length: 12 }, (_, n) => queue(n, { currentIndex: n }));
    mocks.trackCounts.mockResolvedValue([{ queueId: 'q11', _count: { _all: 500 } }]);
    mocks.queues.mockResolvedValue(all);
    mocks.live.mockResolvedValue(new Set(['v11']));
    mocks.tracks.mockResolvedValue([
      { queueId: 'q11', position: 11, title: 'Now' },
      { queueId: 'q11', position: 12, title: 'Next' },
    ]);

    const { rooms } = await getServerDetail('user', GUILD);

    expect(rooms).toHaveLength(12);
    expect(rooms[0]).toMatchObject({
      voiceChannelId: 'v11',
      name: 'Room 12',
      live: true,
      trackCount: 500,
      tracks: [
        { position: 11, title: 'Now' },
        { position: 12, title: 'Next' },
      ],
    });
    expect(rooms[0]?.tracks[0]).not.toHaveProperty('queueId');
    expect(rooms.at(-1)).toMatchObject({
      voiceChannelId: 'v0',
      name: 'Room 1',
      tracks: [],
      trackCount: 0,
    });
    expect(mocks.queues).toHaveBeenCalledTimes(1);
    expect(mocks.live).toHaveBeenCalledTimes(1);
    expect(mocks.tracks).toHaveBeenCalledTimes(1);
    expect(mocks.trackCounts).toHaveBeenCalledTimes(1);
    const where = mocks.tracks.mock.calls[0]?.[0] as { where: { OR: unknown[] } };
    expect(where.where.OR).toHaveLength(12);
    expect(where.where.OR[0]).toEqual({ queueId: 'q11', position: { gte: 11, lte: 111 } });
  });
});

describe('nameSavedDjs', () => {
  it('looks up only the saved ids our database cannot name', async () => {
    mocks.findSettings.mockResolvedValue({ djUserIds: DJS });
    mocks.users.mockResolvedValue([
      { discordId: DJS[1], username: 'bee', globalName: null, avatar: null },
    ]);
    const answers = [{ id: DJS[0], status: 'left' }];
    mocks.lookUp.mockResolvedValue(answers);

    await expect(nameSavedDjs('user', GUILD)).resolves.toBe(answers);
    expect(mocks.lookUp).toHaveBeenCalledWith(GUILD, [DJS[0], DJS[2]]);
    expect(mocks.findSettings.mock.calls[0]?.[0]).toMatchObject({ where: { guildId: 'guild' } });
    expect(mocks.upsertSettings).not.toHaveBeenCalled();
  });

  it.each([null, { djUserIds: [] }])('asks Discord nothing for %j', async (settings) => {
    mocks.findSettings.mockResolvedValue(settings);
    await expect(nameSavedDjs('user', GUILD)).resolves.toEqual([]);
    expect(mocks.lookUp).not.toHaveBeenCalled();
  });

  it('leaves the server page alone', async () => {
    mocks.findSettings.mockResolvedValue({ ...stored, djUserIds: DJS });
    mocks.lookUp.mockRejectedValue(new Error('down'));
    await expect(getServerDetail('user', GUILD)).resolves.toBeDefined();
    expect(mocks.lookUp).not.toHaveBeenCalled();
  });
});

describe('updateGuildSettings', () => {
  it('writes only the keys supplied', async () => {
    await updateGuildSettings('user', GUILD, { djRoleId: null });
    expect(mocks.upsertSettings).toHaveBeenCalledWith({
      where: { guildId: 'guild' },
      update: { djRoleId: null },
      create: { guildId: 'guild', djRoleId: null },
    });
  });

  it('drops repeated DJs, keeping the order', async () => {
    await updateGuildSettings('user', GUILD, { djUserIds: [DJS[1], DJS[0], DJS[1]] });
    expect(mocks.upsertSettings.mock.calls[0]?.[0]).toMatchObject({
      update: { djUserIds: [DJS[1], DJS[0]] },
    });
  });

  it.each([{ defaultVolume: 101 }, { stayConnected: true, guildId: 'other' }, { prefix: '?' }, {}])(
    'refuses %j',
    async (input) => {
      await expect(updateGuildSettings('user', GUILD, input)).rejects.toMatchObject({
        statusCode: 400,
      });
      expect(mocks.upsertSettings).not.toHaveBeenCalled();
    },
  );

  it('accepts a default volume of 100', async () => {
    await updateGuildSettings('user', GUILD, { defaultVolume: 100 });
    expect(mocks.upsertSettings).toHaveBeenCalled();
  });

  it('tells every live room about a 24/7 change, each by its own id', async () => {
    mocks.queues.mockResolvedValue(ROOMS.map((voiceChannelId) => ({ voiceChannelId })));
    mocks.live.mockResolvedValue(new Set(ROOMS));
    await updateGuildSettings('user', GUILD, { stayConnected: true });
    expect(mocks.publish.mock.calls.map(([, message]) => decodePlayerCommand(message))).toEqual(
      ROOMS.map((voiceChannelId) => ({
        action: 'sync-settings',
        guildId: GUILD,
        voiceChannelId,
        issuedBy: GUILD,
        stayConnected: true,
      })),
    );
  });

  it('saves without sending anything when no room is live', async () => {
    await updateGuildSettings('user', GUILD, { autoplayEnabled: true });
    expect(mocks.publish).not.toHaveBeenCalled();
  });
});
