'use client';

/**
 * The player for one voice room: now playing, controls, live queue.
 *
 * All state comes from `useRoom`; commands go out through it and their effect
 * comes back on the same stream, so nothing here guesses at the result.
 */
import { Play, Volume2, VolumeX, X } from 'lucide-react';
import { useEffect, useState } from 'react';

import type { PlayerSnapshot } from '@discord-music/shared';

import { Cover } from '@/components/cover';
import { Command, EmptyState } from '@/components/dashboard/page-header';
import { IconButton, QueueButtons, TransportButtons } from '@/components/dashboard/player-buttons';
import { TrackRow } from '@/components/dashboard/track-row';
import { Equalizer } from '@/components/equalizer';
import { ProgressBar } from '@/components/progress-bar';
import { Badge } from '@/components/ui/badge';
import { artworkFor } from '@/lib/artwork';
import { useRoom, type Room } from '@/lib/player/room-stream';
import { setTone } from '@/lib/song-tone';
import { formatDuration } from '@/lib/utils';

export function LivePlayer({
  guildId,
  voiceChannelId,
  name,
  initial,
}: {
  guildId: string;
  /** The room this player follows and commands; other rooms have their own. */
  voiceChannelId: string;
  name: string;
  initial: PlayerSnapshot | null;
}) {
  const room = useRoom(guildId, voiceChannelId, initial);
  const { state, live, positionMs, error, send } = room;
  const track = state?.current ?? null;
  const cover = track === null ? null : artworkFor(track);

  useEffect(() => {
    setTone('page', cover);
    return () => {
      setTone('page', null);
    };
  }, [cover]);

  if (state === null || track === null) {
    return (
      <EmptyState icon={VolumeX} title={`${name} is quiet`}>
        Start something with <Command>/play</Command> in this voice channel. This page updates live.
      </EmptyState>
    );
  }

  const progress =
    track.isStream || track.durationMs === 0 ? 1 : Math.min(positionMs / track.durationMs, 1);

  return (
    <div className="flex flex-col gap-8">
      <section aria-label="Now playing" className="flex flex-col gap-5">
        <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] items-end gap-5 md:grid-cols-[minmax(9rem,16rem)_minmax(0,1fr)] md:gap-8">
          <Cover url={cover} className="h-auto w-full rounded-xl shadow-2xl shadow-black/25" />
          <div className="flex min-w-0 flex-col gap-2">
            <p className="text-muted-foreground flex items-center gap-2">
              <Equalizer playing={live && !state.paused} />
              {!live ? 'Connecting to' : state.paused ? 'Paused in' : 'Live in'} {name}
            </p>
            <h2 className="line-clamp-3 break-words text-2xl font-semibold leading-tight tracking-tight md:text-4xl">
              {track.uri !== null ? (
                <a
                  href={track.uri}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="underline-offset-4 hover:underline"
                >
                  {track.title}
                </a>
              ) : (
                track.title
              )}
            </h2>
            <p className="text-muted-foreground truncate">{track.author}</p>
          </div>
        </div>

        <div>
          <ProgressBar value={progress} />
          <div className="text-muted-foreground mt-1.5 flex justify-between text-sm tabular-nums">
            <span>{track.isStream ? 'Live stream' : formatDuration(positionMs)}</span>
            <span>
              {track.isStream
                ? ''
                : `-${formatDuration(Math.max(track.durationMs - positionMs, 0))}`}
            </span>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          <TransportButtons paused={state.paused} send={send} />
          <QueueButtons state={state} send={send} dislike={room.dislike} />
          <VolumeSlider volume={state.volume} send={send} />
        </div>

        {error !== null && (
          <p role="alert" className="text-destructive text-sm">
            {error}
          </p>
        )}

        <div className="flex flex-wrap gap-1.5">
          <Badge variant="outline" className="capitalize">
            {track.source}
          </Badge>
          <Badge variant="outline">Requested by {track.requestedByName}</Badge>
          {state.loopMode !== 'off' && <Badge variant="outline">Loop: {state.loopMode}</Badge>}
          {state.autoplayEnabled && <Badge variant="outline">Autoplay</Badge>}
          {state.stayConnected && <Badge variant="outline">24/7</Badge>}
          {state.activeFilter !== null && (
            <Badge variant="outline">Filter: {state.activeFilter}</Badge>
          )}
        </div>
      </section>

      <section className="flex flex-col gap-3">
        <div className="flex items-baseline justify-between gap-4">
          <h2 className="text-lg font-semibold tracking-tight">Up next</h2>
          <span className="text-muted-foreground text-sm tabular-nums">
            {String(state.upcomingTotal)} track{state.upcomingTotal === 1 ? '' : 's'}
          </span>
        </div>
        {state.upcoming.length === 0 ? (
          <p className="text-muted-foreground">
            Queue is empty
            {state.autoplayEnabled ? ', autoplay will pick what comes next.' : '.'}
          </p>
        ) : (
          <ol className="-mx-2">
            {state.upcoming.map((upcoming, index) => (
              <TrackRow
                key={`${upcoming.identifier}-${String(index)}`}
                lead={index + 1}
                title={upcoming.title}
                author={upcoming.author}
                uri={upcoming.uri}
                cover={artworkFor(upcoming)}
                meta={
                  <>
                    <span>{upcoming.requestedByName}</span>
                    <span>{upcoming.isStream ? 'Live' : formatDuration(upcoming.durationMs)}</span>
                  </>
                }
                action={
                  <>
                    <IconButton
                      icon={Play}
                      label={`Play ${upcoming.title} now`}
                      filled
                      onClick={() => {
                        send({ action: 'jump', position: index + 1 });
                      }}
                    />
                    <IconButton
                      icon={X}
                      label={`Remove ${upcoming.title}`}
                      onClick={() => {
                        send({ action: 'remove', position: index + 1 });
                      }}
                    />
                  </>
                }
              />
            ))}
          </ol>
        )}
      </section>
    </div>
  );
}

/** Sends once, when the thumb is let go, rather than on every step of a drag. */
function VolumeSlider({ volume, send }: { volume: number; send: Room['send'] }) {
  const [draft, setDraft] = useState<number | null>(null);
  // The new level has come back from the bot: follow it again.
  useEffect(() => {
    setDraft(null);
  }, [volume]);

  const shown = draft ?? volume;
  const commit = () => {
    if (draft !== null && draft !== volume) send({ action: 'volume', volume: draft });
  };
  return (
    <label className="text-muted-foreground flex w-full items-center gap-3 md:ml-auto md:w-56">
      <Volume2 aria-hidden className="size-5 shrink-0" />
      <input
        type="range"
        min={0}
        max={200}
        value={shown}
        aria-label="Volume percent"
        className="accent-song h-11 min-w-0 flex-1 cursor-pointer"
        onChange={(event) => {
          setDraft(event.target.valueAsNumber);
        }}
        onPointerUp={commit}
        onKeyUp={commit}
        onBlur={commit}
      />
      <span className="w-11 text-right text-sm tabular-nums">{String(shown)}%</span>
    </label>
  );
}
