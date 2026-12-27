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
  getSettingsPage,
  listSessions,
  revokeOtherSessions,
  revokeSession,
} from '@/lib/services/account';
import {
  analyticsDaysSchema,
  getAnalyticsPage,
  getGuildAnalytics,
  listAnalyticsServers,
} from '@/lib/services/analytics';
import { dislikePageQuerySchema, pageDislikesForUser } from '@/lib/services/dislikes';
import { listFavorites, pageFavorites, removeFavorite } from '@/lib/services/favorites';
import { getServerDetail, listServers, updateGuildSettings } from '@/lib/services/guilds';
import {
  clearHistory,
  countHistory,
  historyPageQuerySchema,
  listHistory,
  pageHistory,
  removeHistoryEntry,
} from '@/lib/services/history';
import { getOverviewPage } from '@/lib/services/overview';
import {
  getPlaylistPage,
  getPlaylistsPage,
  playlistPageQuerySchema,
} from '@/lib/services/playlist-pages';
import { restorePlaylistTrack, takeOutPlaylistTrack } from '@/lib/services/playlist-undo';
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
import {
  restoreDislikes,
  restoreFavorite,
  takeOutDislikes,
  takeOutFavorite,
} from '@/lib/services/undo';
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
// The dislikes page takes the same query as the other lists.
const songPage = z.tuple([dislikePageQuerySchema]);
const trackKeys = z.tuple([z.array(z.string().min(1).max(600)).min(1).max(100)]);
const twoIds = z.tuple([z.string(), z.string()]);
const playlistPage = z.tuple([z.string(), playlistPageQuerySchema]);
const analyticsPage = z.tuple([
  z.object({ guild: z.string().optional(), days: analyticsDaysSchema.optional() }),
]);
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
  getOverviewPage: operation(none, ({ userId }) => getOverviewPage(userId)),
  getSettingsPage: operation(none, (c) => getSettingsPage(c.userId, c.sessionToken)),
  listSessions: operation(none, (c) => listSessions(c.userId, c.sessionToken)),
  revokeSession: operation(id, ({ userId }, sessionId) => revokeSession(userId, sessionId)),
  revokeOtherSessions: operation(none, (c) => revokeOtherSessions(c.userId, c.sessionToken)),

  // Library
  listFavorites: operation(none, ({ userId }) => listFavorites(userId)),
  removeFavorite: operation(id, ({ userId }, favoriteId) => removeFavorite(userId, favoriteId)),
  pageFavorites: operation(songPage, ({ userId }, page) => pageFavorites(userId, page)),
  takeOutFavorite: operation(id, ({ userId }, favoriteId) => takeOutFavorite(userId, favoriteId)),
  restoreFavorite: operation(id, ({ userId }, token) => restoreFavorite(userId, token)),
  pageDislikes: operation(songPage, ({ userId }, page) =>
    pageDislikesForUser({ id: userId }, page),
  ),
  takeOutDislikes: operation(trackKeys, ({ userId }, keys) => takeOutDislikes(userId, keys)),
  restoreDislikes: operation(id, ({ userId }, token) => restoreDislikes(userId, token)),
  listHistory: operation(none, ({ userId }) => listHistory(userId)),
  countHistory: operation(none, ({ userId }) => countHistory(userId)),
  pageHistory: operation(historyPage, ({ userId }, page) => pageHistory(userId, page)),
  removeHistoryEntry: operation(id, ({ userId }, entry) => removeHistoryEntry(userId, entry)),
  clearHistory: operation(none, ({ userId }) => clearHistory(userId)),

  // Playlists
  getPlaylistsPage: operation(none, ({ userId }) => getPlaylistsPage(userId)),
  getPlaylistPage: operation(playlistPage, ({ userId }, playlistId, page) =>
    getPlaylistPage(userId, playlistId, page),
  ),
  takeOutPlaylistTrack: operation(twoIds, ({ userId }, playlistId, trackId) =>
    takeOutPlaylistTrack(userId, playlistId, trackId),
  ),
  restorePlaylistTrack: operation(id, ({ userId }, token) => restorePlaylistTrack(userId, token)),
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
  getAnalyticsPage: operation(analyticsPage, ({ userId }, options) =>
    getAnalyticsPage(userId, options),
  ),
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
