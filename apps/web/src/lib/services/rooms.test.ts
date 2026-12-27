// @vitest-environment node
import { playerRoomOwnerKey } from '@discord-music/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  queues: vi.fn(),
  mget: vi.fn<(...keys: string[]) => Promise<(string | null)[]>>(),
  guilds: vi.fn(),
}));

vi.mock('@/lib/db', () => ({ getDb: () => ({ queue: { findMany: mocks.queues } }) }));
vi.mock('@/lib/discord/api', () => ({ fetchManageableGuilds: mocks.guilds }));
vi.mock('@/lib/redis', () => ({ getReadyRedis: () => Promise.resolve({ mget: mocks.mget }) }));
vi.mock('@/lib/sse', () => ({
  initialPlayerEvent: (raw: string | null) =>
    raw === null ? null : { state: { current: { title: raw } } },
}));

import { listLiveRooms, numberRooms } from './rooms';

const GUILD = '300000000000000000';
/** Sixty queues in creation order; the lower the number, the longer unused. */
const queues = Array.from({ length: 60 }, (_, n) => ({
  voiceChannelId: String(400 + n),
  guildId: 'row',
  updatedAt: new Date(n * 1000),
  guild: { discordId: GUILD },
}));

beforeEach(() => {
  mocks.guilds.mockReset().mockResolvedValue([{ id: GUILD, name: 'Server' }]);
  mocks.queues.mockReset().mockResolvedValue(queues);
  mocks.mget.mockReset().mockImplementation((...keys) =>
    // Every room has a player.
    Promise.resolve(keys.map(() => 'song')),
  );
});

describe('numberRooms', () => {
  it('numbers each server apart, in the order given', () => {
    const rows = [
      { guildId: 'a', voiceChannelId: '1' },
      { guildId: 'b', voiceChannelId: '2' },
      { guildId: 'a', voiceChannelId: '3' },
    ];
    expect([...numberRooms(rows)]).toEqual([
      ['1', 'Room 1'],
      ['2', 'Room 1'],
      ['3', 'Room 2'],
    ]);
  });
});

describe('listLiveRooms', () => {
  it('asks once, checks the 50 newest and names them by creation order', async () => {
    const rooms = await listLiveRooms('user');

    expect(mocks.queues).toHaveBeenCalledTimes(1);
    expect(mocks.queues.mock.calls[0]?.[0]).toMatchObject({
      where: { guild: { discordId: { in: [GUILD] }, isActive: true } },
      orderBy: [{ createdAt: 'asc' }, { voiceChannelId: 'asc' }],
    });
    expect(mocks.mget).toHaveBeenCalledTimes(1);
    expect(mocks.mget.mock.calls[0]).toHaveLength(100);
    expect(mocks.mget.mock.calls[0]?.[0]).toBe(playerRoomOwnerKey(GUILD, '459'));
    expect(rooms).toHaveLength(50);
    expect(rooms[0]).toMatchObject({
      voiceChannelId: '459',
      name: 'Room 60',
      guildName: 'Server',
    });
    expect(rooms.at(-1)).toMatchObject({ voiceChannelId: '410', name: 'Room 11' });
  });

  it('shares a call in flight per user and keeps no result', async () => {
    const [first, second] = await Promise.all([listLiveRooms('user'), listLiveRooms('user')]);
    expect(second).toBe(first);
    expect(mocks.queues).toHaveBeenCalledTimes(1);

    await Promise.all([listLiveRooms('user'), listLiveRooms('other')]);
    expect(mocks.queues).toHaveBeenCalledTimes(3);
  });

  it('does not keep a failure', async () => {
    mocks.queues.mockRejectedValueOnce(new Error('db'));
    await expect(listLiveRooms('user')).rejects.toThrow('db');
    await expect(listLiveRooms('user')).resolves.toHaveLength(50);
  });
});
