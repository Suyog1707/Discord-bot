import 'server-only';

/**
 * Guild data for the dashboard: server list, detail (settings + queue
 * snapshot), role and member names, and settings updates. Authorization always
 * goes through `requireManagedGuild`; this module never re-implements
 * permission checks.
 */
import { LIMITS, parseOrThrow, z } from '@discord-music/shared';
import type { GuildSettings } from '@discord-music/database';

import {
  encodePlayerCommand,
  PLAYER_COMMAND_CHANNEL,
  playerCommandSchema,
} from '@discord-music/shared';

import { requireManagedGuild } from '@/lib/authz';
import { getDb } from '@/lib/db';
import { fetchManageableGuilds } from '@/lib/discord/api';
import {
  listGuildRoles,
  lookUpGuildMembers,
  searchGuildMembers,
  type GuildMemberLookup,
  type GuildMemberMatch,
  type GuildRole,
} from '@/lib/discord/guild-lookup';
import { omitUndefined } from '@/lib/object';
import { getRedis } from '@/lib/redis';
import { liveRoomIds, numberRooms } from '@/lib/services/rooms';

export type { GuildMemberLookup, GuildMemberMatch, GuildRole } from '@/lib/discord/guild-lookup';

/** Tracks sent per room: the current one and the next hundred. */
const ROOM_TRACKS = 101;

/**
 * Highest default volume the dashboard saves. `/volume` in Discord still allows
 * up to `LIMITS.VOLUME_MAX`, so a saved value can be higher than this and the
 * page clamps what it shows.
 */
const DASHBOARD_VOLUME_MAX = 100;

const MEMBER_QUERY_MAX = 32;

/** One saved DJ. `name` is null unless they have played something in this server. */
export interface DjUser {
  readonly id: string;
  readonly name: string | null;
  readonly avatar: string | null;
}

export interface ServerListEntry {
  readonly discordId: string;
  readonly name: string;
  readonly icon: string | null;
  readonly owner: boolean;
  /** False → show an invite button instead of a manage link. */
  readonly botPresent: boolean;
}

/** Manageable guilds annotated with bot presence, bot-present first. */
export async function listServers(userId: string): Promise<readonly ServerListEntry[]> {
  const manageable = await fetchManageableGuilds(userId);
  if (manageable.length === 0) return [];

  const present = await getDb().guild.findMany({
    where: { discordId: { in: manageable.map((guild) => guild.id) }, isActive: true },
    select: { discordId: true },
  });
  const presentIds = new Set(present.map((row) => row.discordId));

  return manageable
    .map((guild) => ({
      discordId: guild.id,
      name: guild.name,
      icon: guild.icon,
      owner: guild.owner,
      botPresent: presentIds.has(guild.id),
    }))
    .sort((a, b) => Number(b.botPresent) - Number(a.botPresent) || a.name.localeCompare(b.name));
}

export interface QueueTrackView {
  readonly position: number;
  readonly title: string;
  readonly author: string;
  readonly durationMs: number;
  readonly uri: string | null;
  readonly artworkUrl: string | null;
  readonly isStream: boolean;
  /**
   * Canonical key of the candidate an autoplay pick was chosen as, when the
   * bot recorded one. The initial player snapshot derives its `trackKey`
   * from this so a "not like" pressed before the first live event names the
   * same recording the recommender knows.
   */
  readonly sourceKey: string | null;
}

export interface ServerDetail {
  readonly discordId: string;
  readonly name: string;
  readonly icon: string | null;
  readonly settings: Pick<
    GuildSettings,
    | 'defaultVolume'
    | 'djRoleId'
    | 'djUserIds'
    | 'announceNowPlaying'
    | 'leaveOnEmptyAfter'
    | 'musicChannelId'
    | 'stayConnected'
    | 'autoplayEnabled'
  >;
  /** One per `settings.djUserIds`, in the same order. */
  readonly djUsers: readonly DjUser[];
  /**
   * Every room this server has a saved queue for, most recently active first.
   *
   * A server can play in several voice channels at once and each is its own
   * session with its own queue, so this is a list rather than "the" queue. It
   * was a single row picked by `updatedAt`, which showed one room and silently
   * hid the rest.
   */
  readonly rooms: readonly ServerRoom[];
  /**
   * Every player this deployment runs, and whether this server has added it.
   *
   * A server only needs a second player when somebody tries to play in a
   * second channel, so most will show one present and the rest absent — the
   * list exists so an admin who wants more can add them before hitting the
   * limit rather than after.
   */
  readonly players: readonly ServerPlayer[];
}

/** One player bot, and whether this server has it. */
export interface ServerPlayer {
  readonly clientId: string;
  readonly label: string;
  readonly role: string;
  readonly present: boolean;
}

export interface ServerRoom {
  readonly voiceChannelId: string;
  readonly name: string;
  /** A bot is in this room now, as opposed to a queue saved from last time. */
  readonly live: boolean;
  readonly paused: boolean;
  readonly volume: number;
  readonly loopMode: string;
  readonly currentIndex: number;
  readonly updatedAt: Date;
  /**
   * The current track first (`position === currentIndex`), then at most the
   * next hundred. Already played tracks are not included.
   */
  readonly tracks: readonly QueueTrackView[];
  /** Length of the whole saved queue, played tracks included. */
  readonly trackCount: number;
}

/** A server's settings row, written only the first time it is missing. */
async function readSettings(guildId: string): Promise<GuildSettings> {
  const db = getDb();
  const existing = await db.guildSettings.findUnique({ where: { guildId } });
  // Two requests may both have found nothing. An upsert with something to
  // update is a single `ON CONFLICT` statement; with `update: {}` Prisma reads
  // then creates, and one of the two fails.
  return (
    existing ??
    db.guildSettings.upsert({ where: { guildId }, update: { guildId }, create: { guildId } })
  );
}

function settingsView(settings: GuildSettings): ServerDetail['settings'] {
  return {
    defaultVolume: settings.defaultVolume,
    djRoleId: settings.djRoleId,
    djUserIds: settings.djUserIds,
    announceNowPlaying: settings.announceNowPlaying,
    leaveOnEmptyAfter: settings.leaveOnEmptyAfter,
    musicChannelId: settings.musicChannelId,
    stayConnected: settings.stayConnected,
    autoplayEnabled: settings.autoplayEnabled,
  };
}

/**
 * Names for the saved DJs.
 *
 * Only for people who have played something in this server. A manager can save
 * any id, so naming everyone in our User table would tell them whether an
 * arbitrary person uses this service.
 */
async function namedDjs(
  guildId: string,
  discordIds: readonly string[],
): Promise<readonly DjUser[]> {
  if (discordIds.length === 0) return [];
  const users = await getDb().user.findMany({
    where: { discordId: { in: [...discordIds] }, songHistory: { some: { guildId } } },
    select: { discordId: true, username: true, globalName: true, avatar: true },
  });
  const known = new Map(users.map((user) => [user.discordId, user]));
  return discordIds.map((id) => {
    const user = known.get(id);
    return {
      id,
      name: user === undefined ? null : (user.globalName ?? user.username),
      avatar: user?.avatar ?? null,
    };
  });
}

/** Settings + persisted queue snapshot for the server page. */
export async function getServerDetail(
  userId: string,
  discordGuildId: string,
): Promise<ServerDetail> {
  const { guild, summary } = await requireManagedGuild(userId, discordGuildId);
  const db = getDb();

  const [settings, queues, fleet, presence] = await Promise.all([
    readSettings(guild.id),
    // A guild has one saved queue per voice channel, and several can be live
    // at once. Oldest first, which is what numbers the rooms.
    db.queue.findMany({
      where: { guildId: guild.id },
      orderBy: [{ createdAt: 'asc' }, { voiceChannelId: 'asc' }],
      select: {
        id: true,
        guildId: true,
        voiceChannelId: true,
        paused: true,
        volume: true,
        loopMode: true,
        currentIndex: true,
        updatedAt: true,
      },
    }),
    db.playerBot.findMany({ orderBy: { createdAt: 'asc' } }),
    db.guildBot.findMany({
      where: { guildId: guild.id },
      select: { botClientId: true, present: true },
    }),
  ]);
  const names = numberRooms(queues);
  // Newest first, so the room somebody is most likely looking for leads.
  const recent = [...queues].sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime());

  const [live, tracks, trackCounts, djUsers] = await Promise.all([
    liveRoomIds(
      discordGuildId,
      recent.map((queue) => queue.voiceChannelId),
    ),
    recent.length === 0
      ? []
      : db.queueTrack.findMany({
          where: {
            OR: recent.map((queue) => ({
              queueId: queue.id,
              position: { gte: queue.currentIndex, lte: queue.currentIndex + ROOM_TRACKS - 1 },
            })),
          },
          orderBy: { position: 'asc' },
          select: {
            queueId: true,
            position: true,
            title: true,
            author: true,
            durationMs: true,
            uri: true,
            artworkUrl: true,
            isStream: true,
            sourceKey: true,
          },
        }),
    recent.length === 0
      ? []
      : db.queueTrack.groupBy({
          by: ['queueId'],
          where: { queueId: { in: recent.map((queue) => queue.id) } },
          _count: { _all: true },
        }),
    namedDjs(guild.id, settings.djUserIds),
  ]);
  const totals = new Map(trackCounts.map((row) => [row.queueId, row._count._all]));
  const roomTracks = new Map<string, QueueTrackView[]>();
  for (const { queueId, ...track } of tracks) {
    const list = roomTracks.get(queueId);
    if (list === undefined) roomTracks.set(queueId, [track]);
    else list.push(track);
  }
  const presentIds = new Set(presence.filter((row) => row.present).map((row) => row.botClientId));

  return {
    discordId: guild.discordId,
    name: summary.name,
    icon: summary.icon,
    settings: settingsView(settings),
    djUsers,
    rooms: recent.map((queue) => ({
      voiceChannelId: queue.voiceChannelId,
      name: names.get(queue.voiceChannelId) ?? 'Room',
      live: live.has(queue.voiceChannelId),
      paused: queue.paused,
      volume: queue.volume,
      loopMode: queue.loopMode.toLowerCase(),
      currentIndex: queue.currentIndex,
      updatedAt: queue.updatedAt,
      tracks: roomTracks.get(queue.id) ?? [],
      trackCount: totals.get(queue.id) ?? 0,
    })),
    players: fleet.map((bot) => ({
      clientId: bot.clientId,
      label: bot.label,
      role: bot.role,
      present: presentIds.has(bot.clientId),
    })),
  };
}

/** The server's roles, highest first, for choosing a DJ role. */
export async function listServerRoles(
  userId: string,
  discordGuildId: string,
): Promise<readonly GuildRole[]> {
  await requireManagedGuild(userId, discordGuildId);
  return listGuildRoles(discordGuildId);
}

/**
 * Discord's answer for the saved DJs our own database cannot name.
 *
 * The ids asked about are the saved ones, never the request's. A manager can
 * save any id first, but Discord only names people who are in this server.
 * Separate from `getServerDetail` so that the page never waits for Discord.
 */
export async function nameSavedDjs(
  userId: string,
  discordGuildId: string,
): Promise<readonly GuildMemberLookup[]> {
  const { guild } = await requireManagedGuild(userId, discordGuildId);
  const settings = await getDb().guildSettings.findUnique({
    where: { guildId: guild.id },
    select: { djUserIds: true },
  });
  const djs = await namedDjs(guild.id, settings?.djUserIds ?? []);
  const unnamed = djs.filter((dj) => dj.name === null).map((dj) => dj.id);
  return unnamed.length === 0 ? [] : lookUpGuildMembers(discordGuildId, unnamed);
}

const memberQuerySchema = z
  .string()
  .trim()
  .min(1, 'Type a name to search for.')
  .max(MEMBER_QUERY_MAX, `At most ${String(MEMBER_QUERY_MAX)} characters.`);

/** People in the server matching `query`, for choosing DJs. */
export async function searchServerMembers(
  userId: string,
  discordGuildId: string,
  query: unknown,
): Promise<readonly GuildMemberMatch[]> {
  // The permission check comes before even reading what was asked for.
  await requireManagedGuild(userId, discordGuildId);
  return searchGuildMembers(discordGuildId, parseOrThrow(memberQuerySchema, query));
}

/**
 * Just the player roster and presence for one server.
 *
 * `getServerDetail` computes this too, but the invite button polls until a
 * newly added player shows up and has no business pulling a whole queue back
 * every three seconds to find out.
 */
export async function listServerPlayers(
  userId: string,
  discordGuildId: string,
): Promise<readonly ServerPlayer[]> {
  const { guild } = await requireManagedGuild(userId, discordGuildId);
  const db = getDb();

  const [fleet, presence] = await Promise.all([
    db.playerBot.findMany({ orderBy: { createdAt: 'asc' } }),
    db.guildBot.findMany({
      where: { guildId: guild.id },
      select: { botClientId: true, present: true },
    }),
  ]);
  const presentIds = new Set(presence.filter((row) => row.present).map((row) => row.botClientId));

  return fleet.map((bot) => ({
    clientId: bot.clientId,
    label: bot.label,
    role: bot.role,
    present: presentIds.has(bot.clientId),
  }));
}

export const updateGuildSettingsSchema = z
  .strictObject({
    defaultVolume: z.number().int().min(LIMITS.VOLUME_MIN).max(DASHBOARD_VOLUME_MAX).optional(),
    djRoleId: z
      .string()
      .regex(/^\d{17,20}$/u, 'Must be a Discord role ID.')
      .nullable()
      .optional(),
    /**
     * Individuals granted DJ without needing a role. Standing configuration,
     * but the bot only honours it inside the voice channel it is playing in —
     * it is not a guild-wide grant.
     */
    djUserIds: z
      .array(z.string().regex(/^\d{17,20}$/u, 'Must be a Discord user ID.'))
      .max(50, 'At most 50 named DJs.')
      .transform((ids) => [...new Set(ids)])
      .optional(),
    announceNowPlaying: z.boolean().optional(),
    leaveOnEmptyAfter: z.number().int().min(60).max(3600).optional(),
    stayConnected: z.boolean().optional(),
    autoplayEnabled: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, 'Provide at least one setting to change.');

export type UpdateGuildSettingsInput = z.input<typeof updateGuildSettingsSchema>;

export async function updateGuildSettings(
  userId: string,
  discordGuildId: string,
  input: unknown,
): Promise<ServerDetail['settings']> {
  const { guild } = await requireManagedGuild(userId, discordGuildId);
  const data = omitUndefined(parseOrThrow(updateGuildSettingsSchema, input));

  const settings = await getDb().guildSettings.upsert({
    where: { guildId: guild.id },
    update: data,
    create: { guildId: guild.id, ...data },
  });

  // Live players learn about 24/7 / autoplay changes immediately over the
  // command channel; without Redis they pick them up on the next join. A command
  // addresses one room, so every room with a bot in it gets its own.
  if (data.stayConnected !== undefined || data.autoplayEnabled !== undefined) {
    const redis = getRedis();
    if (redis !== undefined) {
      const queues = await getDb().queue.findMany({
        where: { guildId: guild.id },
        select: { voiceChannelId: true },
      });
      const rooms = await liveRoomIds(
        discordGuildId,
        queues.map((queue) => queue.voiceChannelId),
      );
      await Promise.all(
        [...rooms].map((voiceChannelId) => {
          const sync = playerCommandSchema.parse({
            action: 'sync-settings',
            guildId: discordGuildId,
            voiceChannelId,
            // System-issued on behalf of the guild manager; the guild snowflake
            // stands in because the authorizer is already recorded in the API log.
            issuedBy: discordGuildId,
            ...(data.stayConnected === undefined ? {} : { stayConnected: data.stayConnected }),
            ...(data.autoplayEnabled === undefined
              ? {}
              : { autoplayEnabled: data.autoplayEnabled }),
          });
          return redis.publish(PLAYER_COMMAND_CHANNEL, encodePlayerCommand(sync)).catch(() => 0);
        }),
      );
    }
  }

  return settingsView(settings);
}
