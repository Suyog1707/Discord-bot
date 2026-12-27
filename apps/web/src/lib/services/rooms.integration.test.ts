// @vitest-environment node
/**
 * The live rooms and the server page against a real Postgres and Redis. Use
 * only dedicated disposable services, with the migrations applied:
 *
 *   ROOMS_TEST_DATABASE_URL=postgresql://… ROOMS_TEST_REDIS_URL=redis://… \
 *     pnpm exec vitest run rooms
 */
import { PrismaClient } from '@discord-music/database';
import { encodePlayerEvent, playerRoomOwnerKey, playerStateKey } from '@discord-music/shared';
import { createRedisClient, type Redis } from '@discord-music/shared/redis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const databaseUrl = process.env.ROOMS_TEST_DATABASE_URL;
const redisUrl = process.env.ROOMS_TEST_REDIS_URL;

const mocks = vi.hoisted(() => ({
  db: null as PrismaClient | null,
  redis: null as Redis | null,
  guildId: '',
  discordGuildId: '',
}));

vi.mock('@/lib/db', () => ({ getDb: () => mocks.db }));
vi.mock('@/lib/redis', () => ({
  getReadyRedis: () => Promise.resolve(mocks.redis),
  getRedis: () => mocks.redis,
}));
vi.mock('@/lib/discord/api', () => ({
  fetchManageableGuilds: () => Promise.resolve([{ id: mocks.discordGuildId, name: 'Server' }]),
}));
vi.mock('@/lib/authz', () => ({
  requireManagedGuild: async () => ({
    guild: await mocks.db?.guild.findUniqueOrThrow({ where: { id: mocks.guildId } }),
    summary: { name: 'Server', icon: null },
  }),
}));

const { listLiveRooms } = await import('./rooms');
const { getServerDetail } = await import('./guilds');

describe.runIf(databaseUrl !== undefined && redisUrl !== undefined)(
  'rooms against PostgreSQL and Redis',
  () => {
    const db = new PrismaClient({ datasourceUrl: databaseUrl ?? 'postgresql://x@127.0.0.1:1/x' });
    const run = `it-${String(Date.now())}`;
    const discordGuildId = String(Date.now()).padStart(18, '9');
    const guildId = `${run}-g`;
    const listener = `${run}-u1`;
    const stranger = `${run}-u2`;
    /** Twelve rooms, more than the page used to show; `c01` is the oldest. */
    const channels = Array.from({ length: 12 }, (_, n) => `c${String(n + 1).padStart(2, '0')}`);
    const keys: string[] = [];

    beforeAll(async () => {
      const redis = createRedisClient({ url: redisUrl ?? '' });
      await redis.connect();
      mocks.db = db;
      mocks.redis = redis;
      mocks.guildId = guildId;
      mocks.discordGuildId = discordGuildId;

      await db.guild.create({
        data: { id: guildId, discordId: discordGuildId, name: 'Server', isActive: true },
      });
      await db.user.create({ data: { id: listener, discordId: `d-${listener}`, username: 'ay' } });
      await db.user.create({ data: { id: stranger, discordId: `d-${stranger}`, username: 'bee' } });
      await db.songHistory.create({
        data: {
          guildId,
          userId: listener,
          identifier: 'a',
          title: 'Song',
          author: 'Artist',
          durationMs: 1,
          source: 'YOUTUBE',
        },
      });
      for (const [n, voiceChannelId] of channels.entries()) {
        await db.queue.create({
          data: {
            id: `${run}-${voiceChannelId}`,
            guildId,
            voiceChannelId,
            currentIndex: voiceChannelId === 'c01' ? 3 : 0,
            createdAt: new Date(1_000_000 + n),
          },
        });
      }
      await db.queueTrack.createMany({
        data: Array.from({ length: 150 }, (_, position) => ({
          queueId: `${run}-c01`,
          position,
          identifier: String(position),
          encoded: 'x',
          title: `Track ${String(position)}`,
          author: 'Artist',
          durationMs: 1,
          source: 'YOUTUBE' as const,
        })),
      });

      // Only the first room has a player.
      const owner = playerRoomOwnerKey(discordGuildId, 'c01');
      const state = playerStateKey(discordGuildId, 'c01');
      keys.push(owner, state);
      await redis.set(owner, 'bot', 'EX', 60);
      await redis.set(
        state,
        encodePlayerEvent({
          type: 'QUEUE_UPDATE',
          guildId: discordGuildId,
          voiceChannelId: 'c01',
          sentAt: Date.now(),
          state: {
            current: {
              identifier: 'a',
              title: 'Track 3',
              author: 'Artist',
              durationMs: 1,
              uri: null,
              artworkUrl: null,
              isStream: false,
              source: 'queue',
              requestedByName: 'ay',
              trackKey: 'artist::track 3',
            },
            positionMs: 0,
            paused: false,
            volume: 100,
            loopMode: 'off',
            autoplayEnabled: false,
            stayConnected: false,
            activeFilter: null,
            voiceChannelId: 'c01',
            upcoming: [],
            upcomingTotal: 0,
          },
        }),
        'EX',
        60,
      );
    });

    afterAll(async () => {
      if (keys.length > 0) await mocks.redis?.del(...keys);
      mocks.redis?.disconnect();
      await db.guild.deleteMany({ where: { id: guildId } });
      await db.user.deleteMany({ where: { id: { in: [listener, stranger] } } });
      await db.$disconnect();
    });

    it('lists the live room with its number', async () => {
      const rooms = await listLiveRooms('user');
      expect(rooms.map((room) => [room.voiceChannelId, room.name, room.guildName])).toEqual([
        ['c01', 'Room 1', 'Server'],
      ]);
    });

    it('creates the settings once when two pages load together', async () => {
      await db.guildSettings.deleteMany({ where: { guildId } });
      await Promise.all(Array.from({ length: 8 }, () => getServerDetail('user', discordGuildId)));
      await expect(db.guildSettings.count({ where: { guildId } })).resolves.toBe(1);
    });

    it('shows every room, the current track and the next hundred, and the total', async () => {
      await db.guildSettings.update({
        where: { guildId },
        data: { djUserIds: [`d-${stranger}`, `d-${listener}`] },
      });

      const detail = await getServerDetail('user', discordGuildId);

      expect(detail.rooms).toHaveLength(12);
      const first = detail.rooms.find((room) => room.voiceChannelId === 'c01');
      expect(first).toMatchObject({ name: 'Room 1', live: true, trackCount: 150 });
      expect(first?.tracks).toHaveLength(101);
      expect(first?.tracks[0]?.position).toBe(3);
      expect(first?.tracks.at(-1)?.position).toBe(103);
      const last = detail.rooms.find((room) => room.voiceChannelId === 'c12');
      expect(last).toMatchObject({ name: 'Room 12', live: false, trackCount: 0, tracks: [] });
      expect(detail.djUsers).toEqual([
        { id: `d-${stranger}`, name: null, avatar: null },
        { id: `d-${listener}`, name: 'ay', avatar: null },
      ]);
    });
  },
);
