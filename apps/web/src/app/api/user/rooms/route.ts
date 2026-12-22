/** GET /api/user/rooms: rooms playing now in the servers the user manages. */
import { apiSuccess } from '@/lib/api';
import { authedRoute } from '@/lib/api-route';
import { listLiveRooms } from '@/lib/services/rooms';

export const dynamic = 'force-dynamic';

export const GET = authedRoute('GET /api/user/rooms', 'read', async ({ user }) =>
  apiSuccess(await listLiveRooms(user.id)),
);
