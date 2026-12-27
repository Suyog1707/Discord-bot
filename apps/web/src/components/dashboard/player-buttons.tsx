'use client';

import {
  Pause,
  Play,
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Square,
  ThumbsDown,
  type LucideIcon,
} from 'lucide-react';

import type { PlayerSnapshot } from '@discord-music/shared';

import { Button, type ButtonProps } from '@/components/ui/button';
import type { Room } from '@/lib/player/room-stream';
import { cn } from '@/lib/utils';

export function IconButton({
  icon: Icon,
  label,
  className,
  filled = false,
  ...props
}: { icon: LucideIcon; label: string; filled?: boolean } & Omit<ButtonProps, 'children'>) {
  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      aria-label={label}
      title={label}
      className={cn('[&_svg]:size-5!', filled && '[&_svg]:fill-current', className)}
      {...props}
    >
      <Icon aria-hidden />
    </Button>
  );
}

/** Previous, pause or resume, skip. */
export function TransportButtons({
  paused,
  send,
  previousClassName,
}: {
  paused: boolean;
  send: Room['send'];
  previousClassName?: string;
}) {
  return (
    <>
      <IconButton
        icon={SkipBack}
        label="Previous"
        filled
        className={cn('text-foreground', previousClassName)}
        onClick={() => {
          void send({ action: 'previous' });
        }}
      />
      <IconButton
        icon={paused ? Play : Pause}
        label={paused ? 'Resume' : 'Pause'}
        variant="default"
        filled
        onClick={() => {
          void send({ action: paused ? 'resume' : 'pause' });
        }}
      />
      <IconButton
        icon={SkipForward}
        label="Skip"
        filled
        className="text-foreground"
        onClick={() => {
          void send({ action: 'skip' });
        }}
      />
    </>
  );
}

const NEXT_LOOP = { off: 'track', track: 'queue', queue: 'off' } as const;

/** Shuffle, loop, not like, stop. */
export function QueueButtons({
  state,
  send,
  dislike,
}: {
  state: PlayerSnapshot;
} & Pick<Room, 'send' | 'dislike'>) {
  const { current, loopMode } = state;
  return (
    <>
      <IconButton
        icon={Shuffle}
        label="Shuffle"
        onClick={() => {
          void send({ action: 'shuffle' });
        }}
      />
      <IconButton
        icon={loopMode === 'track' ? Repeat1 : Repeat}
        label={`Loop: ${loopMode}`}
        className={cn(loopMode !== 'off' && 'text-song hover:text-song')}
        onClick={() => {
          void send({ action: 'loop', mode: NEXT_LOOP[loopMode] });
        }}
      />
      {current !== null && (
        <IconButton
          icon={ThumbsDown}
          label="Dislike: never recommend this song to me again"
          onClick={() => {
            dislike(current);
          }}
        />
      )}
      <IconButton
        icon={Square}
        label="Stop"
        filled
        onClick={() => {
          void send({ action: 'stop' });
        }}
      />
    </>
  );
}
