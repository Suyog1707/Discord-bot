'use client';

/** One tab per voice room, and the selected room's player below. */
import { ExternalLink } from 'lucide-react';
import { useState } from 'react';

import type { PlayerSnapshot } from '@discord-music/shared';

import { LivePlayer } from '@/components/dashboard/live-player';
import { TrackRow } from '@/components/dashboard/track-row';
import { Equalizer } from '@/components/equalizer';
import { Button } from '@/components/ui/button';
import { artworkFor } from '@/lib/artwork';
import { cn, formatDuration } from '@/lib/utils';

export interface RoomTab {
  readonly voiceChannelId: string;
  readonly name: string;
  /** Null when no bot is in the room. */
  readonly initial: PlayerSnapshot | null;
  /** What the room had queued when the bot last left it. */
  readonly saved: PlayerSnapshot['upcoming'];
}

export function ServerRooms({
  guildId,
  rooms,
  selectedId,
}: {
  guildId: string;
  rooms: readonly RoomTab[];
  selectedId?: string | undefined;
}) {
  const [selected, setSelected] = useState(
    () =>
      rooms.find((room) => room.voiceChannelId === selectedId)?.voiceChannelId ??
      rooms.find((room) => room.initial !== null)?.voiceChannelId,
  );
  const room = rooms.find((candidate) => candidate.voiceChannelId === selected) ?? rooms[0];
  if (room === undefined) return null;

  return (
    <div className="flex flex-col gap-6">
      <div className="flex items-center gap-3">
        <div
          role="group"
          aria-label="Voice rooms"
          className="flex min-w-0 flex-1 gap-2 overflow-x-auto"
        >
          {rooms.map((candidate) => {
            const active = candidate === room;
            const { initial } = candidate;
            return (
              <button
                key={candidate.voiceChannelId}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  setSelected(candidate.voiceChannelId);
                  // Survives a reload, and tells the player bar which room this is.
                  window.history.replaceState(null, '', `?room=${candidate.voiceChannelId}`);
                }}
                className={cn(
                  'w-44 shrink-0 rounded-lg px-3.5 py-2.5 text-left transition-colors',
                  active ? 'bg-secondary' : 'bg-card hover:bg-accent',
                )}
              >
                <span className="flex items-center justify-between gap-2 font-semibold">
                  {candidate.name}
                  {initial !== null && <Equalizer playing={!initial.paused} />}
                </span>
                <span className="text-muted-foreground block truncate text-sm">
                  {initial?.current?.title ?? 'Quiet'}
                </span>
              </button>
            );
          })}
        </div>
        <Button asChild variant="ghost" size="sm">
          <a
            href={`https://discord.com/channels/${guildId}/${room.voiceChannelId}`}
            target="_blank"
            rel="noreferrer noopener"
          >
            <ExternalLink aria-hidden />
            <span className="max-md:sr-only">Open in Discord</span>
          </a>
        </Button>
      </div>

      {/* Keyed: another room is another stream, not new props for this one. */}
      <LivePlayer
        key={room.voiceChannelId}
        guildId={guildId}
        voiceChannelId={room.voiceChannelId}
        name={room.name}
        initial={room.initial}
      />

      {room.initial === null && room.saved.length > 0 && (
        <section className="flex flex-col gap-3">
          <h2 className="text-lg font-semibold tracking-tight">Saved queue</h2>
          <ol className="-mx-2">
            {room.saved.map((track, index) => (
              <TrackRow
                key={track.identifier}
                lead={index + 1}
                title={track.title}
                author={track.author}
                uri={track.uri}
                cover={artworkFor(track)}
                meta={track.isStream ? 'Live' : formatDuration(track.durationMs)}
              />
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
