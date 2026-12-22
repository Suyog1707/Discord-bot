import { botInviteUrl } from '@discord-music/shared';
import { Server } from 'lucide-react';
import type { Metadata } from 'next';
import { AppLink } from '@/components/navigation/app-link';

import { requireUserOrRedirect, withDiscordLink } from '@/lib/auth/session';
import { guildIconUrl } from '@/lib/discord/cdn';
import { getEnv } from '@/lib/env';
import { listServers } from '@/lib/services/guilds';
import { EmptyState, PageHeader } from '@/components/dashboard/page-header';
import { ServerIcon } from '@/components/dashboard/server-icon';
import { InviteBotButton } from '@/components/dashboard/invite-bot-button';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

export const metadata: Metadata = { title: 'Servers' };
export const dynamic = 'force-dynamic';

function inviteUrl(guildId: string): string {
  // Shared with the bot, which offers the same link in a voice channel when
  // every player is busy: two copies of a permission integer is two chances
  // to drift.
  return botInviteUrl({ clientId: getEnv().DISCORD_CLIENT_ID, guildId });
}

export default async function ServersPage() {
  const user = await requireUserOrRedirect('/dashboard/servers');
  const servers = await withDiscordLink('/dashboard/servers', () => listServers(user.id));

  return (
    <div className="flex flex-col gap-7">
      <PageHeader
        title="Servers"
        description="Servers where you have Manage Server permission. Invite the bot to control music there."
      />

      {servers.length === 0 ? (
        <EmptyState icon={Server} title="No servers to manage">
          You need the Manage Server permission on a server to see it here.
        </EmptyState>
      ) : (
        <ul className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {servers.map((server) => {
            const icon = guildIconUrl({ id: server.discordId, icon: server.icon });
            return (
              <li
                key={server.discordId}
                className="bg-card flex flex-col justify-between gap-5 rounded-xl p-5"
              >
                <div className="flex items-center gap-3.5">
                  <ServerIcon icon={icon} />
                  <div className="min-w-0">
                    <h2 className="truncate font-semibold">{server.name}</h2>
                    <div className="mt-1.5 flex flex-wrap gap-1.5">
                      {server.owner && <Badge variant="outline">Owner</Badge>}
                      {server.botPresent ? (
                        <Badge variant="success">Bot active</Badge>
                      ) : (
                        <Badge variant="outline">Bot not added</Badge>
                      )}
                    </div>
                  </div>
                </div>
                {server.botPresent ? (
                  <Button asChild variant="secondary">
                    <AppLink href={`/dashboard/servers/${server.discordId}`}>Manage</AppLink>
                  </Button>
                ) : (
                  <InviteBotButton
                    guildId={server.discordId}
                    inviteUrl={inviteUrl(server.discordId)}
                  />
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
