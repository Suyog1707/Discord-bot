/** GET /invite: the public "Add to Discord" link, so the page needs no client id. */
import { botInviteUrl } from '@discord-music/shared';
import { NextResponse } from 'next/server';

import { getEnv } from '@/lib/env';

export const dynamic = 'force-dynamic';

export function GET(): NextResponse {
  return NextResponse.redirect(botInviteUrl({ clientId: getEnv().DISCORD_CLIENT_ID }));
}
