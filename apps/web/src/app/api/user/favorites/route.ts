/**
 * GET /api/user/favorites — the signed-in user's favorite tracks, paged.
 *
 * Takes `?q=`, `?sort=` (newest, oldest, title, artist), `?limit=` (1..100,
 * default 50) and `?cursor=` (the previous page's `nextCursor`) and answers
 * `{ items, nextCursor, total }`.
 */
import { apiSuccess } from '@/lib/api';
import { authedRoute } from '@/lib/api-route';
import { pageFavorites } from '@/lib/services/favorites';
import { readSongPageQuery } from '@/lib/services/song-page';

export const dynamic = 'force-dynamic';

export const GET = authedRoute('GET /api/user/favorites', 'read', async ({ user, request }) =>
  apiSuccess(await pageFavorites(user.id, readSongPageQuery(request.nextUrl.searchParams))),
);
