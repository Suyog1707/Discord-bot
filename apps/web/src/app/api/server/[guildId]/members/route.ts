/** GET /api/server/:guildId/members?q=: members matching a name, for choosing DJs. */
import { apiSuccess } from '@/lib/api';
import { authedRoute } from '@/lib/api-route';
import { searchServerMembers } from '@/lib/services/guilds';

export const dynamic = 'force-dynamic';

export const GET = authedRoute<{ guildId: string }>(
  'GET /api/server/:guildId/members',
  'read',
  async ({ user, request, params }) =>
    apiSuccess(
      await searchServerMembers(user.id, params.guildId, request.nextUrl.searchParams.get('q')),
      { headers: { 'Cache-Control': 'private, no-store' } },
    ),
);
