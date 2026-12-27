import { botInviteUrl, isAppError } from '@discord-music/shared';
import { VolumeX } from 'lucide-react';
import type { Metadata } from 'next';
import { revalidatePath } from 'next/cache';
import { notFound, unstable_rethrow } from 'next/navigation';

import { InviteBotButton } from '@/components/dashboard/invite-bot-button';
import { Command } from '@/components/dashboard/page-header';
import { ServerIcon } from '@/components/dashboard/server-icon';
import { ServerRooms } from '@/components/dashboard/server-rooms';
import { ServerSettings } from '@/components/dashboard/server-settings';
import { AppLink } from '@/components/navigation/app-link';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { EmptyState } from '@/components/ui/empty-state';
import { type ActionResult, errorResult } from '@/lib/action-result';
import { requireUserOrRedirect, withDiscordLink } from '@/lib/auth/session';
import { data } from '@/lib/data';
import { guildIconUrl } from '@/lib/discord/cdn';
import type { UpdateGuildSettingsInput } from '@/lib/services/guilds';

import { roomTabs } from './rooms';

export const metadata: Metadata = { title: 'Server' };
export const dynamic = 'force-dynamic';

export default async function ServerDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ guildId: string }>;
  searchParams: Promise<{ room?: string }>;
}) {
  const [{ guildId }, query] = await Promise.all([params, searchParams]);
  await requireUserOrRedirect(`/dashboard/servers/${guildId}`);

  let detail;
  try {
    detail = await withDiscordLink(`/dashboard/servers/${guildId}`, () =>
      data('getServerDetail', guildId),
    );
  } catch (error) {
    // Not managed / bot absent → treat as a missing page rather than an error.
    if (isAppError(error) && (error.statusCode === 403 || error.statusCode === 404)) {
      notFound();
    }
    throw error;
  }

  const icon = guildIconUrl({ id: detail.discordId, icon: detail.icon });

  // Most recently active first, which is also the room the player bar picks.
  const selectedRoom = query.room ?? detail.rooms.find((room) => room.live)?.voiceChannelId;
  const rooms = roomTabs(detail.rooms, detail.settings);

  async function saveSettings(changes: UpdateGuildSettingsInput): Promise<ActionResult> {
    'use server';
    try {
      await requireUserOrRedirect(`/dashboard/servers/${guildId}`);
      await data('updateGuildSettings', guildId, changes);
      revalidatePath(`/dashboard/servers/${guildId}`);
      return { status: 'success', message: 'Settings saved' };
    } catch (error) {
      unstable_rethrow(error);
      return errorResult(error);
    }
  }

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-4">
          <ServerIcon icon={icon} />
          <div className="min-w-0">
            <h1 className="break-words text-3xl font-semibold tracking-tight">{detail.name}</h1>
            <div className="mt-1.5 flex flex-wrap items-center gap-3">
              <Badge variant="success">Bot active</Badge>
              <AppLink
                href={`/dashboard/analytics?guild=${detail.discordId}`}
                className="text-song inline-flex min-h-11 items-center text-sm font-medium underline-offset-4 hover:underline"
              >
                View analytics
              </AppLink>
            </div>
          </div>
        </div>
        <Button asChild variant="outline" size="sm">
          <AppLink href="/dashboard/servers">All servers</AppLink>
        </Button>
      </header>

      {rooms.length === 0 ? (
        <EmptyState icon={VolumeX} title="Nothing is playing here yet">
          Start something with <Command>/play</Command> in a voice channel.
        </EmptyState>
      ) : (
        <ServerRooms guildId={detail.discordId} rooms={rooms} selectedId={selectedRoom} />
      )}

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-2">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Settings</CardTitle>
            <CardDescription>Defaults applied whenever the bot joins voice.</CardDescription>
          </CardHeader>
          <CardContent>
            <ServerSettings
              key={detail.discordId}
              guildId={detail.discordId}
              settings={detail.settings}
              djUsers={detail.djUsers}
              save={saveSettings}
            />
          </CardContent>
        </Card>

        {detail.players.length > 1 && (
          <Card className="min-w-0">
            <CardHeader>
              <CardTitle>Players</CardTitle>
              <CardDescription>
                Discord lets one bot hold one voice channel per server, so playing in several
                channels at once needs several bots. One is enough for most servers.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <ul className="flex flex-col gap-4">
                {detail.players.map((player) => (
                  <li key={player.clientId} className="flex items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-center gap-2 font-medium">
                        {player.label}
                        {player.role === 'primary' && <Badge variant="outline">Commands</Badge>}
                      </p>
                      <p className="text-muted-foreground text-sm">
                        {player.present ? 'In this server' : 'Not added yet'}
                      </p>
                    </div>
                    {player.present ? (
                      <Badge variant="success">Added</Badge>
                    ) : (
                      <InviteBotButton
                        guildId={detail.discordId}
                        clientId={player.clientId}
                        inviteUrl={botInviteUrl({
                          clientId: player.clientId,
                          guildId: detail.discordId,
                          // Only the primary registers slash commands; asking for
                          // them on a player puts a permission in the consent
                          // screen it will never use.
                          withCommands: player.role === 'primary',
                        })}
                      />
                    )}
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        )}
      </div>
    </div>
  );
}
