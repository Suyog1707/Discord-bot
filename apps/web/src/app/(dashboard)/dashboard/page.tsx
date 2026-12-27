import { ArrowRight, History, ListMusic, Volume2 } from 'lucide-react';
import type { Metadata } from 'next';

import { Cover } from '@/components/cover';
import { Command, PageHeader } from '@/components/dashboard/page-header';
import { PlaylistCover } from '@/components/dashboard/playlist-cover';
import { Equalizer } from '@/components/equalizer';
import { AppLink } from '@/components/navigation/app-link';
import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { TrackRow } from '@/components/ui/track-row';
import { artworkFor } from '@/lib/artwork';
import { data } from '@/lib/data';
import { loadPage } from '@/lib/load-page';
import type { OverviewPage } from '@/lib/services/overview';
import type { LiveRoom } from '@/lib/services/rooms';
import { artistName } from '@/lib/utils';

export const metadata: Metadata = { title: 'Overview' };
export const dynamic = 'force-dynamic';

function roomHref(room: LiveRoom): string {
  return `/dashboard/servers/${room.guildId}?room=${room.voiceChannelId}`;
}

function PlayingNow({ rooms }: { rooms: readonly LiveRoom[] }) {
  const [first, ...rest] = rooms;
  if (first === undefined) {
    return (
      <EmptyState icon={Volume2} title="Nothing is playing">
        Start something with <Command>/play</Command> in a voice channel and it shows up here.
      </EmptyState>
    );
  }
  const track = first.state.current;
  return (
    <section
      aria-label="Playing now"
      className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]"
    >
      <AppLink
        href={roomHref(first)}
        className="bg-card hover:bg-accent grid grid-cols-[6.5rem_minmax(0,1fr)] items-end gap-4 rounded-xl p-4 transition-colors sm:grid-cols-[minmax(0,13rem)_minmax(0,1fr)] sm:gap-6 sm:p-5"
      >
        <Cover
          url={track === null ? null : artworkFor(track)}
          uri={track?.uri}
          size="medium"
          className="h-auto w-full rounded-lg"
        />
        <span className="flex min-w-0 flex-col gap-1.5">
          <span className="text-muted-foreground flex items-center gap-2 text-sm">
            <Equalizer playing={!first.state.paused} />
            <span className="truncate">
              {first.name}, {first.guildName}
            </span>
          </span>
          <span className="line-clamp-3 text-xl font-semibold leading-tight tracking-tight sm:text-3xl">
            {track?.title}
          </span>
          <span className="text-muted-foreground truncate">
            {track && artistName(track.author)}
          </span>
          <span className="mt-2 flex items-center gap-1.5 text-sm font-semibold">
            Open room <ArrowRight aria-hidden className="size-4" />
          </span>
        </span>
      </AppLink>
      {rest.length > 0 && (
        <ul className="flex flex-col justify-center gap-1">
          {rest.slice(0, 3).map((room) => (
            <li key={room.voiceChannelId}>
              <AppLink
                href={roomHref(room)}
                className="hover:bg-accent flex items-center gap-3.5 rounded-lg p-2.5 transition-colors"
              >
                <Cover
                  url={room.state.current === null ? null : artworkFor(room.state.current)}
                  uri={room.state.current?.uri}
                  size="small"
                  className="size-14"
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-semibold">{room.state.current?.title}</span>
                  <span className="text-muted-foreground block truncate text-sm">
                    {room.name}, {room.guildName}
                  </span>
                </span>
                <Equalizer playing={!room.state.paused} />
              </AppLink>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function Stat({ value, label, href }: { value: number; label: string; href: string }) {
  return (
    <AppLink href={href} className="group">
      <span className="block text-4xl font-semibold tabular-nums tracking-tight">
        {String(value)}
      </span>
      <span className="text-muted-foreground group-hover:text-foreground underline-offset-4 transition-colors group-hover:underline">
        {label}
      </span>
    </AppLink>
  );
}

function SectionHeading({ title, href }: { title: string; href: string }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
      <AppLink
        href={href}
        aria-label={`See all: ${title}`}
        className="text-muted-foreground hover:text-foreground flex h-11 shrink-0 items-center px-2 text-sm font-semibold underline-offset-4 hover:underline"
      >
        See all
      </AppLink>
    </div>
  );
}

function RecentlyPlayed({ recent }: { recent: OverviewPage['recent'] }) {
  if (recent.length === 0) {
    return (
      <EmptyState icon={History} title="Nothing played yet">
        Play something with <Command>/play</Command> in a voice channel and it is listed here.
      </EmptyState>
    );
  }
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <SectionHeading title="Recently played" href="/dashboard/history" />
      <ul className="-mx-2">
        {recent.slice(0, 6).map((entry) => (
          <TrackRow
            key={entry.id}
            title={entry.title}
            author={entry.author}
            uri={entry.uri}
            cover={entry.artworkUrl}
            date={entry.playedAt}
          />
        ))}
      </ul>
    </section>
  );
}

function YourPlaylists({ playlists }: { playlists: OverviewPage['playlists'] }) {
  if (playlists.length === 0) {
    return (
      <EmptyState
        icon={ListMusic}
        title="No playlists yet"
        action={
          <Button asChild variant="secondary">
            <AppLink href="/dashboard/playlists">Go to Playlists</AppLink>
          </Button>
        }
      >
        Make one or import one on the Playlists page.
      </EmptyState>
    );
  }
  return (
    <section className="flex min-w-0 flex-col gap-2">
      <SectionHeading title="Your playlists" href="/dashboard/playlists" />
      <ul className="cover-grid">
        {playlists.map((playlist) => (
          <li key={playlist.id} className="min-w-0">
            <AppLink
              href={`/dashboard/playlists/${playlist.id}`}
              className="flex flex-col gap-2 transition-opacity hover:opacity-85"
            >
              <PlaylistCover tracks={playlist.tracks} />
              <span className="min-w-0">
                <span className="block truncate font-semibold">{playlist.name}</span>
                <span className="text-muted-foreground block truncate text-sm">
                  {`${String(playlist.trackCount)} song${playlist.trackCount === 1 ? '' : 's'}`}
                </span>
              </span>
            </AppLink>
          </li>
        ))}
      </ul>
    </section>
  );
}

export default async function DashboardOverviewPage() {
  // A failed server list must surface as an error, not as "0 active servers",
  // which looks like missing data instead of an expired Discord connection.
  const { profile, servers, rooms, recent, playlists } = await loadPage('/dashboard', () =>
    data('getOverviewPage'),
  );
  const activeServers = servers.filter((server) => server.botPresent);

  return (
    <div className="flex flex-col gap-9">
      <PageHeader
        title={`Welcome back, ${profile.globalName ?? profile.username}`}
        description="Manage your servers, control playback and curate playlists."
      />

      <PlayingNow rooms={rooms} />

      <section aria-label="Totals" className="flex flex-wrap gap-x-14 gap-y-5">
        <Stat
          value={activeServers.length}
          label={activeServers.length === 1 ? 'active server' : 'active servers'}
          href="/dashboard/servers"
        />
        <Stat
          value={profile.playlistCount}
          label={profile.playlistCount === 1 ? 'playlist' : 'playlists'}
          href="/dashboard/playlists"
        />
      </section>

      {activeServers.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="text-lg font-semibold tracking-tight">Jump back in</h2>
          <div className="flex flex-wrap gap-2">
            {activeServers.slice(0, 6).map((server) => (
              <Button key={server.discordId} asChild variant="secondary" className="max-w-full">
                <AppLink href={`/dashboard/servers/${server.discordId}`}>
                  <span className="truncate">{server.name}</span>
                </AppLink>
              </Button>
            ))}
          </div>
        </section>
      )}

      <RecentlyPlayed recent={recent} />
      <YourPlaylists playlists={playlists} />
    </div>
  );
}
