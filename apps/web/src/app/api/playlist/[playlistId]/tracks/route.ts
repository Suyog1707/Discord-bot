/**
 * GET /api/playlist/:playlistId/tracks — the songs, paged: `?q=`, `?sort=`
 * (position, title, artist, newest), `?limit=` (1..100, default 50) and
 * `?cursor=`, answering `{ items, nextCursor, total }`.
 *
 * POST /api/playlist/:playlistId/tracks — append a track.
 */
import { apiSuccess } from '@/lib/api';
import { authedRoute, readJsonBody } from '@/lib/api-route';
import { pagePlaylistTracks, readPlaylistPageQuery } from '@/lib/services/playlist-pages';
import { addTrackToPlaylist } from '@/lib/services/playlists';

export const dynamic = 'force-dynamic';

export const GET = authedRoute<{ playlistId: string }>(
  'GET /api/playlist/:playlistId/tracks',
  'read',
  async ({ user, request, params }) =>
    apiSuccess(
      await pagePlaylistTracks(
        user.id,
        params.playlistId,
        readPlaylistPageQuery(request.nextUrl.searchParams),
      ),
    ),
);

export const POST = authedRoute<{ playlistId: string }>(
  'POST /api/playlist/:playlistId/tracks',
  'write',
  async ({ user, request, params }) =>
    apiSuccess(await addTrackToPlaylist(user.id, params.playlistId, await readJsonBody(request)), {
      status: 201,
    }),
);
