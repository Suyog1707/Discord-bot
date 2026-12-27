import 'server-only';

/** The overview page in one call, so the website makes one trip for it. */
import { getDb } from '@/lib/db';
import { getProfile } from '@/lib/services/account';
import { listServers } from '@/lib/services/guilds';
import { pageHistory } from '@/lib/services/history';
import { listLiveRooms } from '@/lib/services/rooms';

const RECENT_PLAYS = 6;
const PLAYLISTS = 6;
/** The first covers make a playlist's picture. */
const PLAYLIST_COVERS = 4;

function recentPlaylists(userId: string) {
  return getDb().playlist.findMany({
    where: { ownerId: userId },
    orderBy: { updatedAt: 'desc' },
    take: PLAYLISTS,
    select: {
      id: true,
      name: true,
      trackCount: true,
      tracks: {
        orderBy: { position: 'asc' },
        take: PLAYLIST_COVERS,
        select: { artworkUrl: true, uri: true },
      },
    },
  });
}

export async function getOverviewPage(userId: string) {
  const [profile, servers, rooms, history, playlists] = await Promise.all([
    getProfile(userId),
    listServers(userId),
    listLiveRooms(userId),
    pageHistory(userId, { limit: RECENT_PLAYS }),
    recentPlaylists(userId),
  ]);
  return { profile, servers, rooms, recent: history.items, playlists };
}

export type OverviewPage = Awaited<ReturnType<typeof getOverviewPage>>;
