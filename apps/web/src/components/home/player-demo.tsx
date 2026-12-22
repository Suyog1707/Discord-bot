'use client';

/** The dashboard's player in miniature, with made-up songs to click through. */
import { Pause, Play, SkipBack, SkipForward } from 'lucide-react';
import Image from 'next/image';
import { useEffect, useState } from 'react';

import { IconButton } from '@/components/dashboard/player-buttons';
import { Equalizer } from '@/components/equalizer';
import { ProgressBar } from '@/components/progress-bar';
import { setTone } from '@/lib/song-tone';
import { cn } from '@/lib/utils';

import { DEMO_ROOMS } from './demo-songs';

interface RoomState {
  readonly index: number;
  readonly seconds: number;
  readonly playing: boolean;
}

const START: readonly RoomState[] = [
  { index: 0, seconds: 84, playing: true },
  { index: 0, seconds: 37, playing: true },
  { index: 0, seconds: 120, playing: false },
];

export function PlayerDemo() {
  const [selected, setSelected] = useState(0);
  const [states, setStates] = useState(START);

  // Every playing room moves on, not only the one on screen.
  useEffect(() => {
    const timer = setInterval(() => {
      setStates((current) =>
        current.map((state, room) => {
          const songs = DEMO_ROOMS[room]?.songs ?? [];
          if (!state.playing) return state;
          const ended = state.seconds + 1 >= (songs[state.index]?.seconds ?? 0);
          return ended
            ? { ...state, index: (state.index + 1) % songs.length, seconds: 0 }
            : { ...state, seconds: state.seconds + 1 };
        }),
      );
    }, 1000);
    return () => {
      clearInterval(timer);
    };
  }, []);

  const room = DEMO_ROOMS[selected] ?? DEMO_ROOMS[0];
  const state = states[selected] ?? { index: 0, seconds: 0, playing: false };
  const { songs } = room;
  const song = songs[state.index] ?? songs[0];

  useEffect(() => {
    setTone('page', song.cover.src);
    return () => {
      setTone('page', null);
    };
  }, [song]);

  const change = (next: Partial<RoomState>) => {
    setStates((current) =>
      current.map((value, index) => (index === selected ? { ...value, ...next } : value)),
    );
  };
  const step = (by: number) => {
    change({ index: (state.index + by + songs.length) % songs.length, seconds: 0, playing: true });
  };
  const upNext = Array.from(
    { length: songs.length - 1 },
    (_, offset) => songs[(state.index + 1 + offset) % songs.length] ?? song,
  );

  return (
    <section
      aria-label="Try the player"
      className="bg-popover/80 ring-border grid overflow-hidden rounded-xl shadow-2xl shadow-black/20 ring-1 md:grid-cols-[13rem_minmax(0,1fr)] lg:grid-cols-[14rem_minmax(0,1fr)_17rem]"
    >
      <div className="flex gap-1 overflow-x-auto p-3 md:flex-col">
        {DEMO_ROOMS.map(({ name, songs: roomSongs }, index) => {
          const current = roomSongs[states[index]?.index ?? 0] ?? roomSongs[0];
          return (
            <button
              key={name}
              type="button"
              aria-pressed={index === selected}
              onClick={() => {
                setSelected(index);
              }}
              className={cn(
                'flex w-48 shrink-0 items-center gap-3 rounded-lg p-2 text-left transition-colors md:w-full',
                index === selected ? 'bg-secondary' : 'hover:bg-accent',
              )}
            >
              <Image
                src={current.cover}
                alt=""
                sizes="44px"
                className="size-11 shrink-0 rounded-md"
              />
              <span className="min-w-0 flex-1">
                <span className="block truncate font-semibold">{name}</span>
                <span className="text-muted-foreground block truncate text-sm">
                  {current.title}
                </span>
              </span>
              <Equalizer playing={states[index]?.playing ?? false} />
            </button>
          );
        })}
      </div>

      <div className="grid grid-cols-[6.5rem_minmax(0,1fr)] items-center gap-5 p-5 sm:grid-cols-[minmax(0,14rem)_minmax(0,1fr)] sm:gap-7 sm:p-8">
        <Image
          src={song.cover}
          alt=""
          priority
          sizes="(min-width: 640px) 224px, 104px"
          className="aspect-square w-full rounded-xl shadow-xl shadow-black/25"
        />
        <div className="flex min-w-0 flex-col gap-2">
          <p className="text-muted-foreground text-sm">
            {state.playing ? 'Playing' : 'Paused'} in {room.name}
          </p>
          <h2 className="text-2xl font-semibold leading-tight tracking-tight sm:text-3xl">
            {song.title}
          </h2>
          <p className="text-muted-foreground">{song.artist}</p>
          <ProgressBar value={state.seconds / song.seconds} className="mt-3" />
          <div className="-ml-2.5 mt-1 flex items-center gap-1.5">
            <IconButton
              icon={SkipBack}
              label="Previous"
              filled
              className="text-foreground"
              onClick={() => {
                step(-1);
              }}
            />
            <IconButton
              icon={state.playing ? Pause : Play}
              label={state.playing ? 'Pause' : 'Resume'}
              variant="default"
              filled
              onClick={() => {
                change({ playing: !state.playing });
              }}
            />
            <IconButton
              icon={SkipForward}
              label="Skip"
              filled
              className="text-foreground"
              onClick={() => {
                step(1);
              }}
            />
          </div>
        </div>
      </div>

      <div className="border-border flex-col gap-3 p-5 max-lg:hidden lg:flex lg:border-l">
        <h3 className="font-semibold">Up next</h3>
        <ol className="flex flex-col gap-3">
          {upNext.map((next) => (
            <li key={next.title} className="flex items-center gap-3">
              <Image src={next.cover} alt="" sizes="40px" className="size-10 rounded-md" />
              <span className="min-w-0">
                <span className="block truncate font-medium">{next.title}</span>
                <span className="text-muted-foreground block truncate text-sm">{next.artist}</span>
              </span>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
