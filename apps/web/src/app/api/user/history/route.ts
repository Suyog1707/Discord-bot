/**
 * GET    /api/user/history — the signed-in listener's songs, paged: each once,
 *        with its latest play of 50%+.
 * DELETE /api/user/history — clear the whole history.
 *
 * `GET` takes `?q=`, `?sort=` (newest, oldest, title, artist), `?limit=`
 * (1..100, default 50) and `?cursor=` (the previous page's `nextCursor`) and
 * answers `{ items, nextCursor, total }`.
 */
import { apiSuccess } from '@/lib/api';
import { authedRoute } from '@/lib/api-route';
import { clearHistory, pageHistory } from '@/lib/services/history';
import { readSongPageQuery } from '@/lib/services/song-page';

export const dynamic = 'force-dynamic';

export const GET = authedRoute('GET /api/user/history', 'read', async ({ user, request }) =>
  apiSuccess(await pageHistory(user.id, readSongPageQuery(request.nextUrl.searchParams))),
);

export const DELETE = authedRoute('DELETE /api/user/history', 'write', async ({ user }) =>
  apiSuccess({ removed: await clearHistory(user.id) }),
);
