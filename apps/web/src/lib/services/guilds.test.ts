import { decodePlayerCommand } from '@discord-music/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const GUILD = '300000000000000000';
const ROOMS = ['400000000000000001', '400000000000000002'];
const mocks = vi.hoisted(() => ({
  publish: vi.fn<(channel: string, message: string) => Promise<number>>(),
  live: vi.fn(),
}));
vi.mock('@/lib/authz', () => ({
  requireManagedGuild: () => Promise.resolve({ guild: { id: 'guild' }, summary: {} }),
}));
vi.mock('@/lib/db', () => ({
  getDb: () => ({
    guildSettings: { upsert: () => Promise.resolve({}) },
    queue: {
      findMany: () => Promise.resolve([{ voiceChannelId: ROOMS[0] }, { voiceChannelId: ROOMS[1] }]),
    },
  }),
}));
vi.mock('@/lib/discord/api', () => ({ fetchManageableGuilds: vi.fn() }));
vi.mock('@/lib/redis', () => ({ getRedis: () => ({ publish: mocks.publish }) }));
vi.mock('@/lib/services/rooms', () => ({ liveRoomIds: mocks.live, roomNames: vi.fn() }));

import { updateGuildSettings } from './guilds';

describe('updateGuildSettings', () => {
  beforeEach(() => {
    mocks.publish.mockReset().mockResolvedValue(1);
  });

  it('tells every live room about a 24/7 change, each by its own id', async () => {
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
    mocks.live.mockResolvedValue(new Set());
    await updateGuildSettings('user', GUILD, { autoplayEnabled: true });
    expect(mocks.publish).not.toHaveBeenCalled();
  });
});
