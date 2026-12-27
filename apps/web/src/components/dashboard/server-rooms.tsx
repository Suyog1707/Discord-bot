'use client';

/** A tile per voice room, and the selected room's player below. */
import { ExternalLink } from 'lucide-react';
import { useEffect, useRef, useState, type RefObject } from 'react';

import type { PlayerSnapshot } from '@discord-music/shared';

import { LivePlayer } from '@/components/dashboard/live-player';
import { Equalizer } from '@/components/equalizer';
import { Button } from '@/components/ui/button';
import { TrackRow } from '@/components/ui/track-row';
import { artworkFor } from '@/lib/artwork';
import { useRoom } from '@/lib/player/room-stream';
import { cn } from '@/lib/utils';

export interface RoomTab {
  readonly voiceChannelId: string;
  readonly name: string;
  /** Null when no bot is in the room. */
  readonly initial: PlayerSnapshot | null;
  /** What the room had queued when the bot last left it. */
  readonly saved: PlayerSnapshot['upcoming'];
}

/** What the selected tile shows now. */
interface Shown {
  readonly id: string;
  readonly state: PlayerSnapshot | null;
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
      rooms.find((room) => room.initial !== null)?.voiceChannelId ??
      // Named even when all are quiet, so a refresh that re-sorts cannot switch players.
      rooms[0]?.voiceChannelId,
  );
  /**
   * The last live state of each room left, valid for the page data it was taken
   * under: fresh data is newer than anything remembered.
   */
  const [seen, setSeen] = useState<{
    rooms: readonly RoomTab[];
    states: ReadonlyMap<string, PlayerSnapshot | null>;
  }>(() => ({ rooms, states: new Map() }));
  /** A ref, not state: every live event would otherwise render everything twice. */
  const shown = useRef<Shown | null>(null);
  const room = rooms.find((candidate) => candidate.voiceChannelId === selected) ?? rooms[0];
  if (room === undefined) return null;

  // Null is a room that went quiet, so only an unseen room falls back.
  const latest = ({ voiceChannelId, initial }: RoomTab) => {
    const state = seen.rooms === rooms ? seen.states.get(voiceChannelId) : undefined;
    return state === undefined ? initial : state;
  };
  const rememberLeft = () => {
    const left = shown.current;
    if (left?.id !== room.voiceChannelId) return;
    setSeen((current) => ({
      rooms,
      states: new Map(current.rooms === rooms ? current.states : []).set(left.id, left.state),
    }));
  };

  return (
    <div className="flex flex-col gap-6">
      <div className="flex min-w-0 flex-col gap-3">
        <div className="flex items-center justify-between gap-3">
          <h2 className="text-lg font-semibold tracking-tight">Voice rooms</h2>
          <Button asChild variant="ghost" size="sm">
            <a
              href={`https://discord.com/channels/${guildId}/${room.voiceChannelId}`}
              target="_blank"
              rel="noreferrer noopener"
            >
              <ExternalLink aria-hidden />
              Open in Discord
            </a>
          </Button>
        </div>
        <div
          role="group"
          aria-label="Voice rooms"
          className="grid grid-cols-[repeat(auto-fill,minmax(min(100%,9rem),1fr))] gap-2"
        >
          {rooms.map((candidate) => {
            const active = candidate === room;
            return (
              <button
                key={candidate.voiceChannelId}
                type="button"
                aria-pressed={active}
                onClick={() => {
                  rememberLeft();
                  setSelected(candidate.voiceChannelId);
                  // Survives a reload, and tells the player bar which room this is.
                  window.history.replaceState(null, '', `?room=${candidate.voiceChannelId}`);
                }}
                className={cn(
                  'min-h-11 min-w-0 rounded-lg px-3.5 py-2.5 text-left transition-colors',
                  active ? 'bg-brand-soft' : 'bg-card hover:bg-accent',
                )}
              >
                {active ? (
                  <LiveSummary
                    guildId={guildId}
                    room={candidate}
                    initial={latest(candidate)}
                    shown={shown}
                  />
                ) : (
                  <RoomSummary name={candidate.name} state={latest(candidate)} />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Keyed: another room is another stream, not new props for this one. */}
      <LivePlayer
        key={room.voiceChannelId}
        guildId={guildId}
        voiceChannelId={room.voiceChannelId}
        name={room.name}
        initial={latest(room)}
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
                durationMs={track.durationMs}
                isStream={track.isStream}
              />
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}

/** The selected tile follows the stream the player already has open. */
function LiveSummary({
  guildId,
  room,
  initial,
  shown,
}: {
  guildId: string;
  room: RoomTab;
  initial: PlayerSnapshot | null;
  shown: RefObject<Shown | null>;
}) {
  const { state } = useRoom(guildId, room.voiceChannelId, initial, room.name);
  const id = room.voiceChannelId;
  useEffect(() => {
    shown.current = { id, state };
  }, [id, state, shown]);
  return <RoomSummary name={room.name} state={state} />;
}

function RoomSummary({ name, state }: { name: string; state: PlayerSnapshot | null }) {
  const track = state?.current ?? null;
  return (
    <>
      <span className="flex items-center justify-between gap-2 font-semibold">
        <span className="truncate">{name}</span>
        {state !== null && track !== null && <Equalizer playing={!state.paused} />}
      </span>
      <span className="text-muted-foreground block truncate text-sm">
        {track?.title ?? 'Quiet'}
      </span>
    </>
  );
}
