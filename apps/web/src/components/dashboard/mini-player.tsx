'use client';

/**
 * The player bar that stays put while the dashboard moves around it.
 *
 * It lives in the dashboard layout, which Next keeps mounted across pages. The
 * list of rooms is re-read on navigation and when the tab comes back; the
 * chosen room itself is live.
 */
import { ThumbsDown } from 'lucide-react';
import { usePathname, useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';

import type { ApiResponse } from '@discord-music/shared';

import { Cover } from '@/components/cover';
import { IconButton, TransportButtons } from '@/components/dashboard/player-buttons';
import { AppLink } from '@/components/navigation/app-link';
import { ProgressBar } from '@/components/progress-bar';
import { Select } from '@/components/ui/select';
import { toast } from '@/components/ui/toast';
import { artworkFor } from '@/lib/artwork';
import { useRoom } from '@/lib/player/room-stream';
import type { LiveRoom } from '@/lib/services/rooms';
import { setTone } from '@/lib/song-tone';

export function MiniPlayer() {
  const pathname = usePathname();
  const [rooms, setRooms] = useState<readonly LiveRoom[]>([]);
  const openedRoom = useSearchParams().get('room');
  const [chosen, setChosen] = useState<string | null>(null);

  // Opening a room on a server page also points the bar at it.
  useEffect(() => {
    if (openedRoom !== null) setChosen(openedRoom);
  }, [openedRoom]);

  useEffect(() => {
    const controller = new AbortController();
    const load = () => {
      if (document.visibilityState !== 'visible') return;
      fetch('/api/user/rooms', { signal: controller.signal })
        .then(async (response) => (await response.json()) as ApiResponse<readonly LiveRoom[]>)
        .then((body) => {
          if (body.success) setRooms(body.data);
        })
        .catch(() => {
          // The bar is an extra: keep whatever it was showing.
        });
    };
    load();
    document.addEventListener('visibilitychange', load);
    return () => {
      controller.abort();
      document.removeEventListener('visibilitychange', load);
    };
  }, [pathname]);

  // Until somebody picks a room, follow the server being looked at.
  const room =
    rooms.find((candidate) => candidate.voiceChannelId === chosen) ??
    rooms.find((candidate) => pathname.endsWith(`/servers/${candidate.guildId}`)) ??
    rooms[0];
  if (room === undefined) return null;

  return <MiniPlayerBar key={room.voiceChannelId} room={room} rooms={rooms} choose={setChosen} />;
}

function MiniPlayerBar({
  room,
  rooms,
  choose,
}: {
  room: LiveRoom;
  rooms: readonly LiveRoom[];
  choose: (voiceChannelId: string) => void;
}) {
  const { state, positionMs, error, send, dislike } = useRoom(
    room.guildId,
    room.voiceChannelId,
    room.state,
  );
  const track = state?.current ?? null;
  const cover = track === null ? null : artworkFor(track);

  // Only the player that sent a command gets its error, so none is told twice.
  useEffect(() => {
    if (error !== null) toast.error(error);
  }, [error]);

  useEffect(() => {
    setTone('player', cover);
    return () => {
      setTone('player', null);
    };
  }, [cover]);

  if (state === null || track === null) return null;

  return (
    // globals.css places and sizes the bar, to follow the tab bar below it.
    <section
      aria-label="Player"
      data-mini-player
      className="bg-popover/92 fixed inset-x-0 z-20 flex items-center gap-4 px-3 backdrop-blur-xl sm:pl-[calc(1.25rem+env(safe-area-inset-left,0px))] sm:pr-[calc(1.25rem+env(safe-area-inset-right,0px))]"
    >
      <ProgressBar
        value={track.isStream || track.durationMs === 0 ? 1 : positionMs / track.durationMs}
        className="absolute inset-x-0 top-0 h-0.5 rounded-none"
      />
      <AppLink
        href={`/dashboard/servers/${room.guildId}?room=${room.voiceChannelId}`}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-3 rounded-md"
      >
        <Cover url={cover} uri={track.uri} size="small" />
        <span className="min-w-0">
          <span className="block truncate font-semibold">{track.title}</span>
          <span className="text-muted-foreground block truncate text-sm">
            {track.author}, {room.name}
          </span>
        </span>
      </AppLink>
      <div className="flex shrink-0 items-center gap-1">
        <TransportButtons paused={state.paused} send={send} previousClassName="max-sm:hidden" />
      </div>
      <div className="hidden min-w-0 flex-1 items-center justify-end gap-2 sm:flex">
        <IconButton
          icon={ThumbsDown}
          label="Dislike: never recommend this song to me again"
          onClick={() => {
            dislike(track);
          }}
        />
        {rooms.length > 1 && (
          <Select
            size="sm"
            align="end"
            aria-label="Room to control"
            value={room.voiceChannelId}
            onValueChange={choose}
            options={rooms.map((candidate) => ({
              value: candidate.voiceChannelId,
              label: `${candidate.name}, ${candidate.guildName}`,
            }))}
            className="min-w-0 max-w-56"
          />
        )}
      </div>
    </section>
  );
}
