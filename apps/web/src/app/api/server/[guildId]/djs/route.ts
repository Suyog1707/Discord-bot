/** GET /api/server/:guildId/djs: who the saved DJs without a known name are. */
import { apiSuccess } from '@/lib/api';
import { authedRoute } from '@/lib/api-route';
import { nameSavedDjs } from '@/lib/services/guilds';

export const dynamic = 'force-dynamic';

export const GET = authedRoute<{ guildId: string }>(
  'GET /api/server/:guildId/djs',
  'read',
  async ({ user, params }) =>
    apiSuccess(await nameSavedDjs(user.id, params.guildId), {
      headers: { 'Cache-Control': 'private, no-store' },
    }),
);
