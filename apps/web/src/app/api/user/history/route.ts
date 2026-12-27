/**
 * GET    /api/user/history — the signed-in listener's songs, paged: each once,
 *        with its latest play of 50%+.
 * DELETE /api/user/history — clear the whole history.
 *
 * `GET` takes `?limit=` (1..100, default 50) and `?cursor=` (the previous
 * page's `nextCursor`) and answers `{ items, nextCursor, total }`.
 */
import { parseOrThrow } from '@discord-music/shared';

import { apiSuccess } from '@/lib/api';
import { authedRoute } from '@/lib/api-route';
import { clearHistory, historyPageQuerySchema, pageHistory } from '@/lib/services/history';

export const dynamic = 'force-dynamic';

export const GET = authedRoute('GET /api/user/history', 'read', async ({ user, request }) => {
  const params = request.nextUrl.searchParams;
  const cursor = params.get('cursor');
  const limit = params.get('limit');

  // An empty parameter means the same as an absent one.
  const query = parseOrThrow(historyPageQuerySchema, {
    ...(cursor === null || cursor === '' ? {} : { cursor }),
    ...(limit === null || limit === '' ? {} : { limit }),
  });

  return apiSuccess(await pageHistory(user.id, query));
});

export const DELETE = authedRoute('DELETE /api/user/history', 'write', async ({ user }) =>
  apiSuccess({ removed: await clearHistory(user.id) }),
);
