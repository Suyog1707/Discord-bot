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

  useEffect(() => {
    setTone('player', cover);
    return () => {
      setTone('player', null);
    };
  }, [cover]);

  if (state === null || track === null) return null;

  return (
    <section
      aria-label="Player"
      data-mini-player
      className="bg-popover/92 fixed inset-x-0 bottom-[calc(62px+env(safe-area-inset-bottom))] z-20 flex h-[68px] items-center gap-4 px-3 backdrop-blur-xl md:bottom-0 md:h-20 md:px-5"
    >
      <ProgressBar
        value={track.isStream || track.durationMs === 0 ? 1 : positionMs / track.durationMs}
        className="absolute inset-x-0 top-0 h-0.5 rounded-none"
      />
      <AppLink
        href={`/dashboard/servers/${room.guildId}?room=${room.voiceChannelId}`}
        className="flex min-w-0 flex-1 items-center gap-3"
      >
        <Cover url={cover} />
        <span className="min-w-0">
          <span className="block truncate font-semibold">{track.title}</span>
          {error === null ? (
            <span className="text-muted-foreground block truncate text-sm">
              {track.author}, {room.name}
            </span>
          ) : (
            <span role="alert" className="text-destructive block truncate text-sm">
              {error}
            </span>
          )}
        </span>
      </AppLink>
      <div className="flex shrink-0 items-center gap-1">
        <TransportButtons paused={state.paused} send={send} previousClassName="max-md:hidden" />
      </div>
      <div className="hidden min-w-0 flex-1 items-center justify-end gap-2 md:flex">
        <IconButton
          icon={ThumbsDown}
          label="Not like: never recommend this song to me again"
          onClick={() => {
            dislike(track);
          }}
        />
        {rooms.length > 1 && (
          <select
            aria-label="Room to control"
            value={room.voiceChannelId}
            onChange={(event) => {
              choose(event.target.value);
            }}
            className="border-input/60 bg-popover h-10 min-w-0 max-w-56 rounded-lg border px-2.5 text-sm"
          >
            {rooms.map((candidate) => (
              <option key={candidate.voiceChannelId} value={candidate.voiceChannelId}>
                {candidate.name}, {candidate.guildName}
              </option>
            ))}
          </select>
        )}
      </div>
    </section>
  );
}
