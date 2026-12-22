/** GET /invite[?guild=id]: the "Add to Discord" link, so no page needs the client id. */
import { botInviteUrl } from '@discord-music/shared';
import { NextResponse, type NextRequest } from 'next/server';

import { getEnv } from '@/lib/env';

export const dynamic = 'force-dynamic';

export function GET(request: NextRequest): NextResponse {
  const clientId = getEnv().DISCORD_CLIENT_ID;
  const guildId = request.nextUrl.searchParams.get('guild') ?? '';
  return NextResponse.redirect(
    botInviteUrl(/^\d{17,20}$/u.test(guildId) ? { clientId, guildId } : { clientId }),
  );
}
