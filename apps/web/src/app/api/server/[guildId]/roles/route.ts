/** GET /api/server/:guildId/roles: the server's roles, for choosing a DJ role. */
import { apiSuccess } from '@/lib/api';
import { authedRoute } from '@/lib/api-route';
import { listServerRoles } from '@/lib/services/guilds';

export const dynamic = 'force-dynamic';

export const GET = authedRoute<{ guildId: string }>(
  'GET /api/server/:guildId/roles',
  'read',
  async ({ user, params }) =>
    apiSuccess(await listServerRoles(user.id, params.guildId), {
      headers: { 'Cache-Control': 'private, no-store' },
    }),
);
