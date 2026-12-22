import { botInviteUrl, identityOf } from '@discord-music/shared';
import { isAppError } from '@discord-music/shared';
import { VolumeX } from 'lucide-react';
import type { Metadata } from 'next';
import { AppLink } from '@/components/navigation/app-link';
import { notFound, redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';

import { requireUserOrRedirect, withDiscordLink } from '@/lib/auth/session';
import { formNumber, formString } from '@/lib/forms';
import { guildIconUrl } from '@/lib/discord/cdn';
import { getServerDetail, updateGuildSettings, type ServerRoom } from '@/lib/services/guilds';
import { InviteBotButton } from '@/components/dashboard/invite-bot-button';
import { Command, EmptyState } from '@/components/dashboard/page-header';
import { PendingSubmitButton } from '@/components/dashboard/pending-submit-button';
import { ServerIcon } from '@/components/dashboard/server-icon';
import { ServerRooms } from '@/components/dashboard/server-rooms';
import { SwitchField } from '@/components/dashboard/switch-field';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export const metadata: Metadata = { title: 'Server' };
export const dynamic = 'force-dynamic';

export default async function ServerDetailPage({
  params,
  searchParams,
}: {
  params: Promise<{ guildId: string }>;
  searchParams: Promise<{ room?: string; saved?: string }>;
}) {
  const [{ guildId }, query] = await Promise.all([params, searchParams]);
  const user = await requireUserOrRedirect(`/dashboard/servers/${guildId}`);

  let detail;
  try {
    detail = await withDiscordLink(`/dashboard/servers/${guildId}`, () =>
      getServerDetail(user.id, guildId),
    );
  } catch (error) {
    // Not managed / bot absent → treat as a missing page rather than an error.
    if (isAppError(error) && (error.statusCode === 403 || error.statusCode === 404)) {
      notFound();
    }
    throw error;
  }

  const icon = guildIconUrl({ id: detail.discordId, icon: detail.icon });

  /**
   * One seed per room.
   *
   * Last persisted state seeds each live view; that room's SSE stream takes
   * over from its first event. Position is unknown between persists, so it
   * starts at 0.
   */
  const toSnapshotTrack = (track: ServerRoom['tracks'][number]) => ({
    // The persisted view has no identifier/source; position + URI are enough
    // to seed the display until the first live snapshot replaces everything.
    identifier: `persisted-${String(track.position)}`,
    title: track.title,
    author: track.author,
    durationMs: track.durationMs,
    uri: track.uri,
    artworkUrl: track.artworkUrl,
    isStream: track.isStream,
    source: 'queue',
    requestedByName: 'queue',
    // The canonical key the bot itself would use, so a "not like" pressed
    // before the first live snapshot arrives names the same song.
    trackKey: track.sourceKey ?? identityOf(track.author, track.title).key,
  });
  const seedFor = (room: ServerRoom) => {
    const current = room.tracks.find((track) => track.position === room.currentIndex) ?? null;
    if (current === null || !room.live) return null;
    const upcoming = room.tracks.filter((track) => track.position > room.currentIndex);
    return {
      current: toSnapshotTrack(current),
      positionMs: 0,
      paused: room.paused,
      volume: room.volume,
      loopMode: room.loopMode.toLowerCase() as 'off' | 'track' | 'queue',
      autoplayEnabled: detail.settings.autoplayEnabled,
      stayConnected: detail.settings.stayConnected,
      activeFilter: null,
      voiceChannelId: room.voiceChannelId,
      upcoming: upcoming.slice(0, 100).map(toSnapshotTrack),
      upcomingTotal: upcoming.length,
    };
  };
  // Most recently active first, which is also the room the player bar picks.
  const selectedRoom = query.room ?? detail.rooms.find((room) => room.live)?.voiceChannelId;
  const byName = [...detail.rooms].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true }),
  );
  const rooms = byName.map((room) => ({
    voiceChannelId: room.voiceChannelId,
    name: room.name,
    initial: seedFor(room),
    saved: room.tracks
      .filter((track) => track.position >= room.currentIndex)
      .slice(0, 100)
      .map(toSnapshotTrack),
  }));

  async function saveSettings(formData: FormData) {
    'use server';
    const actor = await requireUserOrRedirect(`/dashboard/servers/${guildId}`);

    const djRoleRaw = formString(formData, 'djRoleId').trim();
    // One textarea, one ID per line — `formString` reads a single value, so
    // the splitting happens here rather than with repeated form fields.
    const djUserIds = formString(formData, 'djUserIds')
      .split(/[\s,]+/u)
      .map((id) => id.trim())
      .filter((id) => id !== '');
    await updateGuildSettings(actor.id, guildId, {
      defaultVolume: formNumber(formData, 'defaultVolume'),
      leaveOnEmptyAfter: formNumber(formData, 'leaveOnEmptyAfter'),
      announceNowPlaying: formData.get('announceNowPlaying') === 'on',
      stayConnected: formData.get('stayConnected') === 'on',
      autoplayEnabled: formData.get('autoplayEnabled') === 'on',
      djRoleId: djRoleRaw === '' ? null : djRoleRaw,
      djUserIds,
    });

    revalidatePath(`/dashboard/servers/${guildId}`);
    redirect(`/dashboard/servers/${guildId}?saved=1`);
  }

  return (
    <div className="flex flex-col gap-8">
      <header className="flex flex-wrap items-center justify-between gap-4">
        <div className="flex min-w-0 items-center gap-4">
          <ServerIcon icon={icon} />
          <div className="min-w-0">
            <h1 className="truncate text-3xl font-semibold tracking-tight">{detail.name}</h1>
            <div className="mt-1.5 flex flex-wrap items-center gap-3">
              <Badge variant="success">Bot active</Badge>
              <AppLink
                href={`/dashboard/analytics?guild=${detail.discordId}`}
                className="text-song text-sm font-medium underline-offset-4 hover:underline"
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
        <Card>
          <CardHeader>
            <CardTitle>Settings</CardTitle>
            <CardDescription>Defaults applied whenever the bot joins voice.</CardDescription>
          </CardHeader>
          <CardContent>
            {/* Server-action form: no client JS needed for settings writes. */}
            <form action={saveSettings} className="flex flex-col gap-5">
              <div className="grid gap-5 sm:grid-cols-2">
                <div className="grid content-start gap-2">
                  <Label htmlFor="defaultVolume">Default volume (%)</Label>
                  <Input
                    id="defaultVolume"
                    name="defaultVolume"
                    type="number"
                    min={0}
                    max={200}
                    defaultValue={detail.settings.defaultVolume}
                    required
                  />
                </div>
                <div className="grid content-start gap-2">
                  <Label htmlFor="leaveOnEmptyAfter">Auto-leave after (seconds)</Label>
                  <Input
                    id="leaveOnEmptyAfter"
                    name="leaveOnEmptyAfter"
                    type="number"
                    min={60}
                    max={3600}
                    defaultValue={detail.settings.leaveOnEmptyAfter}
                    required
                  />
                </div>
              </div>

              <div className="grid gap-2">
                <Label htmlFor="djRoleId">DJ role ID</Label>
                <Input
                  id="djRoleId"
                  name="djRoleId"
                  type="text"
                  inputMode="numeric"
                  pattern="\d{17,20}"
                  placeholder="Empty lets everyone control music"
                  defaultValue={detail.settings.djRoleId ?? ''}
                />
                <p className="text-muted-foreground text-sm">
                  Right-click a role in Discord, then Copy Role ID (developer mode required).
                </p>
              </div>

              <div className="grid gap-2">
                <Label htmlFor="djUserIds">DJ user IDs</Label>
                <textarea
                  id="djUserIds"
                  name="djUserIds"
                  rows={3}
                  placeholder="One Discord user ID per line"
                  defaultValue={detail.settings.djUserIds.join('\n')}
                  className="border-input bg-card placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 w-full rounded-lg border px-3 py-2 text-base outline-none focus-visible:ring-[3px] md:text-sm"
                />
                <p className="text-muted-foreground text-sm">
                  Named DJs, for when you would rather not create a role. Like the DJ role, this
                  only applies while they are in the voice channel the bot is playing in. Whoever
                  starts the music always controls their own session and can share it with{' '}
                  <Command>/dj add</Command>.
                </p>
              </div>

              <div className="flex flex-col gap-4">
                <SwitchField
                  name="announceNowPlaying"
                  label="Announce now playing"
                  help="Posts each song in the text channel."
                  defaultChecked={detail.settings.announceNowPlaying}
                />
                <SwitchField
                  name="stayConnected"
                  label="24/7 mode"
                  help="Stay in voice and rejoin after restarts."
                  defaultChecked={detail.settings.stayConnected}
                />
                <SwitchField
                  name="autoplayEnabled"
                  label="Smart autoplay"
                  help="Continue with similar tracks when the queue ends."
                  defaultChecked={detail.settings.autoplayEnabled}
                />
              </div>

              <div className="flex flex-wrap items-center gap-4">
                <PendingSubmitButton pendingLabel="Saving…">Save settings</PendingSubmitButton>
                {query.saved === '1' && (
                  <p role="status" className="text-muted-foreground text-sm">
                    Settings saved.
                  </p>
                )}
              </div>
            </form>
          </CardContent>
        </Card>

        {detail.players.length > 1 && (
          <Card>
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
