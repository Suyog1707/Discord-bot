import { cn } from '@/lib/utils';

/** Playback position. Display only: the bot has no seek command for the web. */
export function ProgressBar({ value, className }: { value: number; className?: string }) {
  return (
    <div aria-hidden className={cn('bg-track h-1 overflow-hidden rounded-full', className)}>
      <div
        className="bg-song h-full origin-left transition-transform duration-1000 ease-linear"
        style={{ transform: `scaleX(${String(Math.min(Math.max(value, 0), 1))})` }}
      />
    </div>
  );
}
