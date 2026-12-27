import 'server-only';

/**
 * Everything a page may read or change, by name.
 *
 * Runs only beside the database. The user always comes from the session, never
 * from the caller, so no operation takes a user id. Arguments are checked here
 * because they can arrive over HTTP; services still validate `unknown` input.
 */
import { NotFoundError, parseOrThrow, z } from '@discord-music/shared';

import {
  getProfile,
  listSessions,
  revokeOtherSessions,
  revokeSession,
} from '@/lib/services/account';
import {
  analyticsDaysSchema,
  getGuildAnalytics,
  listAnalyticsServers,
} from '@/lib/services/analytics';
import { listFavorites, removeFavorite } from '@/lib/services/favorites';
import { getServerDetail, listServers, updateGuildSettings } from '@/lib/services/guilds';
import {
  clearHistory,
  countHistory,
  historyPageQuerySchema,
  listHistory,
  pageHistory,
  removeHistoryEntry,
} from '@/lib/services/history';
import {
  createPlaylist,
  deletePlaylist,
  duplicatePlaylist,
  getPlaylist,
  importPlaylist,
  listPlaylists,
  removeTrackFromPlaylist,
  updatePlaylist,
} from '@/lib/services/playlists';
import { listLiveRooms } from '@/lib/services/rooms';
import {
  disconnectSpotify,
  getSpotifyStatus,
  importSpotifyItem,
  listImportable,
  setSpotifyAutoplayOptIn,
  syncSpotifyPlaylist,
} from '@/lib/services/spotify';
import { isSpotifyConfigured } from '@/lib/spotify/client';

export interface OperationContext {
  readonly userId: string;
  readonly sessionToken: string | null;
}

const none = z.tuple([]);
const id = z.tuple([z.string()]);
const input = z.tuple([z.unknown()]);
const idAndInput = z.tuple([z.string(), z.unknown()]);
const historyPage = z.tuple([historyPageQuerySchema]);
// JSON turns a passed-on `undefined` into `null`, so both mean the default.
const idAndDays = z.union([id, z.tuple([z.string(), analyticsDaysSchema.nullish()])]);

function operation<TArgs extends unknown[], TResult>(
  args: z.ZodType<TArgs>,
  run: (context: OperationContext, ...args: TArgs) => Promise<TResult>,
) {
  return { args, run };
}

export const operations = {
  // Account
  getProfile: operation(none, ({ userId }) => getProfile(userId)),
  listSessions: operation(none, (c) => listSessions(c.userId, c.sessionToken)),
  revokeSession: operation(id, ({ userId }, sessionId) => revokeSession(userId, sessionId)),
  revokeOtherSessions: operation(none, (c) => revokeOtherSessions(c.userId, c.sessionToken)),

  // Library
  listFavorites: operation(none, ({ userId }) => listFavorites(userId)),
  removeFavorite: operation(id, ({ userId }, favoriteId) => removeFavorite(userId, favoriteId)),
  listHistory: operation(none, ({ userId }) => listHistory(userId)),
  countHistory: operation(none, ({ userId }) => countHistory(userId)),
  pageHistory: operation(historyPage, ({ userId }, page) => pageHistory(userId, page)),
  removeHistoryEntry: operation(id, ({ userId }, entry) => removeHistoryEntry(userId, entry)),
  clearHistory: operation(none, ({ userId }) => clearHistory(userId)),

  // Playlists
  listPlaylists: operation(none, ({ userId }) => listPlaylists(userId)),
  getPlaylist: operation(id, ({ userId }, playlistId) => getPlaylist(userId, playlistId)),
  createPlaylist: operation(input, ({ userId }, values) => createPlaylist(userId, values)),
  updatePlaylist: operation(idAndInput, ({ userId }, playlistId, values) =>
    updatePlaylist(userId, playlistId, values),
  ),
  deletePlaylist: operation(id, ({ userId }, playlistId) => deletePlaylist(userId, playlistId)),
  duplicatePlaylist: operation(id, ({ userId }, playlistId) =>
    duplicatePlaylist(userId, playlistId),
  ),
  importPlaylist: operation(input, ({ userId }, document) => importPlaylist(userId, document)),
  removeTrackFromPlaylist: operation(
    z.tuple([z.string(), z.string()]),
    ({ userId }, playlistId, trackId) => removeTrackFromPlaylist(userId, playlistId, trackId),
  ),

  // Spotify
  isSpotifyConfigured: operation(none, () => Promise.resolve(isSpotifyConfigured())),
  getSpotifyStatus: operation(none, ({ userId }) => getSpotifyStatus(userId)),
  disconnectSpotify: operation(none, ({ userId }) => disconnectSpotify(userId)),
  setSpotifyAutoplayOptIn: operation(z.tuple([z.boolean()]), ({ userId }, optIn) =>
    setSpotifyAutoplayOptIn(userId, optIn),
  ),
  listImportable: operation(none, ({ userId }) => listImportable(userId)),
  importSpotifyItem: operation(id, ({ userId }, spotifyId) => importSpotifyItem(userId, spotifyId)),
  syncSpotifyPlaylist: operation(id, ({ userId }, playlistId) =>
    syncSpotifyPlaylist(userId, playlistId),
  ),

  // Servers
  listServers: operation(none, ({ userId }) => listServers(userId)),
  getServerDetail: operation(id, ({ userId }, guildId) => getServerDetail(userId, guildId)),
  updateGuildSettings: operation(idAndInput, ({ userId }, guildId, values) =>
    updateGuildSettings(userId, guildId, values),
  ),
  getGuildAnalytics: operation(idAndDays, ({ userId }, guildId, days?: 7 | 30 | 90 | null) =>
    getGuildAnalytics(userId, guildId, days ?? 30),
  ),
  listAnalyticsServers: operation(none, ({ userId }) => listAnalyticsServers(userId)),
  listLiveRooms: operation(none, ({ userId }) => listLiveRooms(userId)),
};

export type Operations = typeof operations;

/** Look an operation up by name, check its arguments and run it. */
export async function runOperation(
  name: string,
  context: OperationContext,
  args: unknown,
): Promise<unknown> {
  if (!Object.hasOwn(operations, name)) throw new NotFoundError('Unknown data operation.');
  const { args: schema, run } = operations[name as keyof Operations] as {
    args: z.ZodType<unknown[]>;
    run: (context: OperationContext, ...args: unknown[]) => Promise<unknown>;
  };
  return run(context, ...parseOrThrow(schema, args));
}
