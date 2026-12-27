import 'server-only';

/** What is playing right now, across every server the user manages. */
import { playerRoomOwnerKey, playerStateKey, type PlayerSnapshot } from '@discord-music/shared';

import { getDb } from '@/lib/db';
import { fetchManageableGuilds } from '@/lib/discord/api';
import { getReadyRedis } from '@/lib/redis';
import { initialPlayerEvent } from '@/lib/sse';

/** Saved queues checked for a live player; far above what a fleet can serve. */
const MAX_CANDIDATES = 50;

/**
 * What to call each room, keyed by voice channel id.
 *
 * Only ids are stored. Discord would give the real channel names to the bot
 * token, but that token is kept to a few narrow reads (docs/SECURITY.md), so
 * rooms are numbered in the order the bot first played in them, which never
 * reshuffles.
 *
 * `rows` must hold every queue of each server in them, ordered by `createdAt`
 * then `voiceChannelId`.
 */
export function numberRooms(
  rows: readonly { readonly voiceChannelId: string; readonly guildId: string }[],
): ReadonlyMap<string, string> {
  const counts = new Map<string, number>();
  return new Map(
    rows.map((row) => {
      const number = (counts.get(row.guildId) ?? 0) + 1;
      counts.set(row.guildId, number);
      return [row.voiceChannelId, `Room ${String(number)}`];
    }),
  );
}

export interface LiveRoom {
  readonly guildId: string;
  readonly guildName: string;
  readonly voiceChannelId: string;
  readonly name: string;
  readonly state: PlayerSnapshot;
}

/**
 * Which of a server's rooms a bot is in at this moment.
 *
 * The owner claim is written by the bot holding the room and expires with it,
 * so a queue saved last week is not mistaken for music playing now.
 */
export async function liveRoomIds(
  guildId: string,
  voiceChannelIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const redis = await getReadyRedis().catch(() => undefined);
  if (redis === undefined || voiceChannelIds.length === 0) return new Set();
  const owners = await redis
    .mget(...voiceChannelIds.map((id) => playerRoomOwnerKey(guildId, id)))
    .catch(() => []);
  return new Set(voiceChannelIds.filter((_, index) => owners[index] != null));
}

/** Calls still running, per user: the page and the player bar ask together. */
const inFlightLiveRooms = new Map<string, Promise<readonly LiveRoom[]>>();

/** Nothing is kept once it settles: live state has to stay current. */
export function listLiveRooms(userId: string): Promise<readonly LiveRoom[]> {
  const existing = inFlightLiveRooms.get(userId);
  if (existing !== undefined) return existing;

  const attempt = readLiveRooms(userId).finally(() => {
    inFlightLiveRooms.delete(userId);
  });
  inFlightLiveRooms.set(userId, attempt);
  return attempt;
}

async function readLiveRooms(userId: string): Promise<readonly LiveRoom[]> {
  const redis = await getReadyRedis().catch(() => undefined);
  if (redis === undefined) return [];

  const guilds = new Map((await fetchManageableGuilds(userId)).map((guild) => [guild.id, guild]));
  if (guilds.size === 0) return [];

  // Every queue, in numbering order: the same rows name the rooms and supply
  // the most recently used ones to look for a player in.
  const queues = await getDb().queue.findMany({
    where: { guild: { discordId: { in: [...guilds.keys()] }, isActive: true } },
    orderBy: [{ createdAt: 'asc' }, { voiceChannelId: 'asc' }],
    select: {
      voiceChannelId: true,
      guildId: true,
      updatedAt: true,
      guild: { select: { discordId: true } },
    },
  });
  if (queues.length === 0) return [];
  const names = numberRooms(queues);

  const rooms = [...queues]
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
    .slice(0, MAX_CANDIDATES)
    .map((queue) => ({ guildId: queue.guild.discordId, voiceChannelId: queue.voiceChannelId }));
  const values = await redis
    .mget(
      ...rooms.map((room) => playerRoomOwnerKey(room.guildId, room.voiceChannelId)),
      ...rooms.map((room) => playerStateKey(room.guildId, room.voiceChannelId)),
    )
    .catch(() => []);

  return rooms.flatMap((room, index) => {
    if (values[index] == null) return [];
    const raw = values[rooms.length + index] ?? null;
    const state = initialPlayerEvent(raw, room.guildId, room.voiceChannelId)?.state;
    if (state?.current == null) return [];
    return [
      {
        ...room,
        state,
        guildName: guilds.get(room.guildId)?.name ?? '',
        name: names.get(room.voiceChannelId) ?? 'Room',
      },
    ];
  });
}
