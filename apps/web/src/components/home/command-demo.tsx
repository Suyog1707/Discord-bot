'use client';

/** Pick a command, see what the bot does with it. */
import Image from 'next/image';
import { useState } from 'react';

import { LogoMark } from '@/components/logo';
import { SITE } from '@/lib/site';
import { cn } from '@/lib/utils';

import { LOW_TIDE, PAPER_LANTERNS, STATIC_BLOOM, type DemoSong } from './demo-songs';

const COMMANDS: readonly {
  readonly name: string;
  readonly typed: string;
  readonly reply: string;
  readonly song?: DemoSong;
}[] = [
  { name: '/play', typed: '/play low tide', reply: 'Playing in Lounge', song: LOW_TIDE },
  {
    name: '/favorite add',
    typed: '/favorite add',
    reply: 'Saved to your favorites',
    song: PAPER_LANTERNS,
  },
  {
    name: '/playlist add',
    typed: '/playlist add Late night mix',
    reply: 'Added to Late night mix',
    song: STATIC_BLOOM,
  },
  { name: '/dj add', typed: '/dj add @Jonah', reply: 'Jonah can now control this session' },
];

export function CommandDemo() {
  const [selected, setSelected] = useState(0);
  const command = COMMANDS[selected];
  if (command === undefined) return null;

  return (
    <section className="grid items-center gap-8 md:grid-cols-2 md:gap-16">
      <div className="flex flex-col gap-4">
        <h2 className="text-3xl font-semibold tracking-tight">Works from chat</h2>
        <p className="text-muted-foreground max-w-[48ch] text-lg">
          Type a command in Discord and the dashboard follows along live.
        </p>
        <div className="mt-2 flex flex-wrap gap-2">
          {COMMANDS.map(({ name }, index) => (
            <button
              key={name}
              type="button"
              aria-pressed={index === selected}
              onClick={() => {
                setSelected(index);
              }}
              className={cn(
                'h-11 rounded-lg px-4 font-mono text-sm transition-colors',
                index === selected
                  ? 'bg-primary text-primary-foreground'
                  : 'bg-secondary text-muted-foreground hover:text-foreground',
              )}
            >
              {name}
            </button>
          ))}
        </div>
      </div>

      <div
        aria-live="polite"
        className="bg-popover/80 ring-border flex min-h-60 flex-col gap-5 rounded-xl p-6 ring-1"
      >
        <div className="flex gap-3">
          <span
            aria-hidden
            className="bg-secondary flex size-10 shrink-0 items-center justify-center rounded-full font-semibold"
          >
            M
          </span>
          <div className="min-w-0">
            <p className="font-semibold">Meera</p>
            <p className="break-words font-mono text-sm">{command.typed}</p>
          </div>
        </div>
        <div className="flex gap-3">
          <LogoMark className="size-10 rounded-full" />
          <div className="min-w-0 flex-1">
            <p className="font-semibold">{SITE.name}</p>
            <div className="bg-secondary mt-2 flex items-center gap-3.5 rounded-lg p-3">
              {command.song !== undefined && (
                <Image
                  src={command.song.cover}
                  alt=""
                  sizes="60px"
                  className="size-15 shrink-0 rounded-md"
                />
              )}
              <div className="min-w-0">
                <p className="text-muted-foreground text-sm">{command.reply}</p>
                {command.song !== undefined && (
                  <>
                    <p className="truncate font-semibold">{command.song.title}</p>
                    <p className="text-muted-foreground truncate text-sm">{command.song.artist}</p>
                  </>
                )}
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
