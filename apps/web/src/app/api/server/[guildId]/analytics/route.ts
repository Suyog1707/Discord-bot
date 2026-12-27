/** GET /api/server/:guildId/analytics?days=7|30|90 — listening analytics, 30 by default. */
import { parseOrThrow } from '@discord-music/shared';

import { apiSuccess } from '@/lib/api';
import { authedRoute } from '@/lib/api-route';
import { analyticsDaysQuerySchema, getGuildAnalytics } from '@/lib/services/analytics';

export const dynamic = 'force-dynamic';

export const GET = authedRoute<{ guildId: string }>(
  'GET /api/server/:guildId/analytics',
  'read',
  async ({ user, request, params }) => {
    // Absent and empty both mean the default.
    const raw = request.nextUrl.searchParams.get('days');
    const days = parseOrThrow(analyticsDaysQuerySchema, raw === null || raw === '' ? '30' : raw);
    return apiSuccess(await getGuildAnalytics(user.id, params.guildId, days));
  },
);
