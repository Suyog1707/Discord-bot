import { cn } from '@/lib/utils';

/** Three small bars: moving while a room plays, still while it is paused. */
export function Equalizer({ playing, className }: { playing: boolean; className?: string }) {
  return (
    <span aria-hidden className={cn('flex h-3 shrink-0 items-end gap-0.5', className)}>
      {['', '[animation-delay:-0.5s]', '[animation-delay:-0.25s]'].map((delay) => (
        <span
          key={delay}
          className={cn(
            'bg-song h-full w-0.5 origin-bottom [transform:scaleY(0.25)]',
            playing && 'animate-equalizer',
            delay,
          )}
        />
      ))}
    </span>
  );
}
