/** GET /api/server — manageable servers with bot presence, plays and last viewed. */
import { apiSuccess } from '@/lib/api';
import { authedRoute } from '@/lib/api-route';
import { listAnalyticsServers } from '@/lib/services/analytics';

export const dynamic = 'force-dynamic';

export const GET = authedRoute('GET /api/server', 'read', async ({ user }) =>
  apiSuccess(await listAnalyticsServers(user.id)),
);
