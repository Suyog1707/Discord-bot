'use client';

/**
 * "Playing now" on the overview.
 *
 * The big card follows its room live, like the player bar below it, so the two
 * never name different songs. The smaller rows are as the page loaded them:
 * every live room costs the server an open stream.
 */
import { ArrowRight, Volume2 } from 'lucide-react';

import { Cover } from '@/components/cover';
import { Command } from '@/components/dashboard/page-header';
import { Equalizer } from '@/components/equalizer';
import { AppLink } from '@/components/navigation/app-link';
import { EmptyState } from '@/components/ui/empty-state';
import { artworkFor } from '@/lib/artwork';
import { useRoom } from '@/lib/player/room-stream';
import type { LiveRoom } from '@/lib/services/rooms';
import { artistName } from '@/lib/utils';

function roomHref(room: LiveRoom): string {
  return `/dashboard/servers/${room.guildId}?room=${room.voiceChannelId}`;
}

function NothingPlaying() {
  return (
    <EmptyState icon={Volume2} title="Nothing is playing">
      Start something with <Command>/play</Command> in a voice channel and it shows up here.
    </EmptyState>
  );
}

function LiveCard({ room }: { room: LiveRoom }) {
  const { state } = useRoom(room.guildId, room.voiceChannelId, room.state, room.name);
  const track = state?.current ?? null;
  if (state === null || track === null) return <NothingPlaying />;
  return (
    <AppLink
      href={roomHref(room)}
      className="bg-card hover:bg-accent grid grid-cols-[6.5rem_minmax(0,1fr)] items-end gap-4 rounded-xl p-4 transition-colors sm:grid-cols-[minmax(0,13rem)_minmax(0,1fr)] sm:gap-6 sm:p-5"
    >
      <Cover
        url={artworkFor(track)}
        uri={track.uri}
        size="medium"
        className="h-auto w-full rounded-lg"
      />
      <span className="flex min-w-0 flex-col gap-1.5">
        <span className="text-muted-foreground flex items-center gap-2 text-sm">
          <Equalizer playing={!state.paused} />
          <span className="truncate">
            {room.name}, {room.guildName}
          </span>
        </span>
        <span className="line-clamp-3 text-xl font-semibold leading-tight tracking-tight sm:text-3xl">
          {track.title}
        </span>
        <span className="text-muted-foreground truncate">{artistName(track.author)}</span>
        <span className="mt-2 flex items-center gap-1.5 text-sm font-semibold">
          Open room <ArrowRight aria-hidden className="size-4" />
        </span>
      </span>
    </AppLink>
  );
}

export function PlayingNow({ rooms }: { rooms: readonly LiveRoom[] }) {
  const [first, ...rest] = rooms;
  if (first === undefined) return <NothingPlaying />;
  return (
    <section
      aria-label="Playing now"
      className="grid grid-cols-1 gap-5 lg:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)]"
    >
      <LiveCard room={first} />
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
