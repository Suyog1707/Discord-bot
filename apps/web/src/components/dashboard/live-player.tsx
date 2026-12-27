'use client';

/**
 * The player for one voice room: now playing, controls, live queue.
 *
 * All state comes from `useRoom`; commands go out through it and their effect
 * comes back on the same stream, so nothing here guesses at the result.
 */
import { Play, Volume2, VolumeX, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import type { PlayerSnapshot } from '@discord-music/shared';

import { Cover } from '@/components/cover';
import { Command } from '@/components/dashboard/page-header';
import { IconButton, QueueButtons, TransportButtons } from '@/components/dashboard/player-buttons';
import { Equalizer } from '@/components/equalizer';
import { ProgressBar } from '@/components/progress-bar';
import { Badge } from '@/components/ui/badge';
import { EmptyState } from '@/components/ui/empty-state';
import { Slider } from '@/components/ui/slider';
import { TrackRow } from '@/components/ui/track-row';
import { artworkFor } from '@/lib/artwork';
import { useRoom, type Room } from '@/lib/player/room-stream';
import { setTone } from '@/lib/song-tone';
import { artistName, formatDuration } from '@/lib/utils';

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
  const room = useRoom(guildId, voiceChannelId, initial, name);
  const { state, live, positionMs, send } = room;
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
          <Cover
            url={cover}
            uri={track.uri}
            className="h-auto w-full rounded-xl shadow-2xl shadow-black/25"
          />
          <div className="flex min-w-0 flex-col gap-2">
            <p className="text-muted-foreground flex min-w-0 items-center gap-2">
              <Equalizer playing={live && !state.paused} />
              <span className="min-w-0 break-words">
                {!live ? 'Connecting to' : state.paused ? 'Paused in' : 'Live in'} {name}
              </span>
            </p>
            <h2 className="relative flex min-h-11 flex-col justify-center text-2xl font-semibold leading-tight tracking-tight md:text-4xl">
              {track.uri !== null ? (
                // The link clips itself and is not positioned, so its touch area is not clipped.
                <a
                  href={track.uri}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="md:pointer-fine:after:hidden line-clamp-3 w-fit max-w-full break-words underline-offset-4 after:absolute after:inset-0 hover:underline"
                >
                  {track.title}
                </a>
              ) : (
                <span className="line-clamp-3 break-words">{track.title}</span>
              )}
            </h2>
            <p className="text-muted-foreground truncate">{artistName(track.author)}</p>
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

        <div className="flex flex-wrap gap-1.5">
          {track.source !== '' && (
            <Badge variant="outline" className="capitalize">
              {track.source}
            </Badge>
          )}
          {track.requestedByName !== '' && (
            <Badge variant="outline">Requested by {track.requestedByName}</Badge>
          )}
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
                  upcoming.requestedByName === '' ? undefined : (
                    <span>{upcoming.requestedByName}</span>
                  )
                }
                durationMs={upcoming.durationMs}
                isStream={upcoming.isStream}
                action={
                  <>
                    <IconButton
                      icon={Play}
                      label={`Play ${upcoming.title} now`}
                      filled
                      onClick={() => {
                        void send({ action: 'jump', position: index + 1 });
                      }}
                    />
                    <IconButton
                      icon={X}
                      label={`Remove ${upcoming.title}`}
                      onClick={() => {
                        void send({ action: 'remove', position: index + 1 });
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

/** How long an accepted level may take to come back from the bot. */
const VOLUME_WAIT_MS = 6_000;

/** Sends once, when the thumb is let go, rather than on every step of a drag. */
function VolumeSlider({ volume, send }: { volume: number; send: Room['send'] }) {
  const [draft, setDraft] = useState<number | null>(null);
  /** Counts moves of the thumb, so an older command's answer changes nothing. */
  const moves = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const newMove = () => {
    moves.current += 1;
    clearTimeout(timer.current);
    return moves.current;
  };
  // The new level has come back from the bot: follow it again.
  useEffect(() => {
    setDraft(null);
  }, [volume]);
  useEffect(
    () => () => {
      newMove();
    },
    [],
  );

  return (
    <div className="text-muted-foreground flex min-h-11 w-full items-center gap-3 md:ml-auto md:w-56">
      <Volume2 aria-hidden className="size-5 shrink-0" />
      <Slider
        aria-label="Volume percent"
        className="min-w-0 flex-1"
        max={200}
        suffix="%"
        value={draft ?? volume}
        onValueChange={(next) => {
          newMove();
          setDraft(next);
        }}
        onValueCommit={(next) => {
          if (next === volume) return;
          const move = newMove();
          void send({ action: 'volume', volume: next }).then((accepted) => {
            if (move !== moves.current) return;
            if (!accepted) setDraft(null);
            else {
              // Accepted but never applied: show the real level again.
              timer.current = setTimeout(() => {
                setDraft(null);
              }, VOLUME_WAIT_MS);
            }
          });
        }}
      />
    </div>
  );
}
