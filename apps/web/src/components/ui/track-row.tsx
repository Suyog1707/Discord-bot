import type { HTMLAttributes, ReactNode, Ref } from 'react';

import { LocalDate } from './local-date';
import { Skeleton } from './skeleton';

import { Cover } from '@/components/cover';
import { Equalizer } from '@/components/equalizer';
import { artistName, cn, formatDuration } from '@/lib/utils';

// Shared with the skeleton, so loading rows have the same box and columns.
const ROW = 'flex items-center gap-3 rounded-lg px-2 py-1.5';
const LEAD = 'text-muted-foreground flex w-7 shrink-0 justify-end text-sm tabular-nums';
const BODY = 'flex min-w-0 flex-1 flex-col md:flex-row md:items-center md:gap-4';
const TITLE_BLOCK = 'relative flex min-h-11 min-w-0 flex-col justify-center md:flex-1';
const DETAILS =
  'text-muted-foreground flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm tabular-nums md:gap-x-4';
const DATE = 'md:min-w-24';
const LENGTH = 'md:min-w-14 md:text-right';

export interface TrackRowProps extends Omit<HTMLAttributes<HTMLElement>, 'title' | 'children'> {
  ref?: Ref<HTMLElement> | undefined;
  as?: 'li' | 'div' | undefined;
  /** Position number or a checkbox. */
  lead?: ReactNode;
  title: string;
  author: string;
  uri?: string | null | undefined;
  cover?: string | null | undefined;
  meta?: ReactNode;
  /** `null` keeps the column empty so other rows stay lined up. */
  date?: Date | string | null | undefined;
  /** `null` keeps the column empty, as for `date`. */
  durationMs?: number | null | undefined;
  isStream?: boolean | undefined;
  state?: 'playing' | 'paused' | undefined;
  selected?: boolean | undefined;
  action?: ReactNode;
}

/**
 * One song in any list: queue, playlist, favorites, history, disliked, charts.
 *
 * On a phone the details drop below the title instead of squeezing it, and the
 * position number goes away.
 */
export function TrackRow({
  as,
  lead,
  title,
  author,
  uri,
  cover,
  meta,
  date,
  durationMs,
  isStream = false,
  state,
  selected = false,
  action,
  className,
  ...props
}: TrackRowProps) {
  // The ref type fits both elements; TypeScript only needs one of them named.
  const Row = (as ?? 'li') as 'div';
  const numbered = typeof lead === 'number';
  const equalizer = state && <Equalizer playing={state === 'playing'} />;
  const length = isStream ? 'Live' : durationMs == null ? null : formatDuration(durationMs);
  const hasLength = isStream || durationMs !== undefined;
  const hasDetails = meta !== undefined || date !== undefined || hasLength;

  return (
    <Row
      {...(props as HTMLAttributes<HTMLDivElement> & { ref?: Ref<HTMLDivElement> })}
      className={cn(
        ROW,
        'transition-colors',
        state !== undefined || selected ? 'bg-brand-soft' : 'hover:bg-accent',
        className,
      )}
    >
      {lead !== undefined && (
        // Without a cover there is nowhere else for a phone to show the state.
        <span
          className={cn(
            LEAD,
            numbered && !(state !== undefined && cover === undefined) && 'max-md:hidden',
          )}
        >
          {numbered && state !== undefined ? equalizer : lead}
        </span>
      )}
      {cover !== undefined && (
        <span className="relative flex shrink-0">
          <Cover url={cover} uri={uri} size="small" />
          {state !== undefined && (
            <span
              className={cn(
                'bg-background/75 absolute inset-0 flex items-center justify-center rounded-md',
                numbered && 'md:hidden',
              )}
            >
              {equalizer}
            </span>
          )}
        </span>
      )}
      {cover === undefined && !numbered && equalizer}
      {state !== undefined && (
        <span className="sr-only">{state === 'playing' ? 'Now playing' : 'Paused'}</span>
      )}
      <span className={BODY}>
        <span className={TITLE_BLOCK}>
          <span className={cn('block font-medium', state !== undefined && 'text-brand')}>
            {uri != null ? (
              // The link truncates itself, or a clipping parent would cut its focus outline.
              // It is not positioned, so the touch-target pseudo-element is not clipped.
              <a
                href={uri}
                target="_blank"
                rel="noreferrer noopener"
                className="md:pointer-fine:after:hidden block w-fit max-w-full truncate underline-offset-4 after:absolute after:inset-0 hover:underline focus-visible:-outline-offset-2"
              >
                {title}
              </a>
            ) : (
              <span className="block truncate">{title}</span>
            )}
          </span>
          <span className="text-muted-foreground block truncate text-sm">{artistName(author)}</span>
        </span>
        {hasDetails && (
          <span className={DETAILS}>
            {meta}
            {date !== undefined && (
              <span className={cn(DATE, date === null && 'max-md:hidden')}>
                {date !== null && <LocalDate date={date} />}
              </span>
            )}
            {hasLength && (
              <span className={cn(LENGTH, length === null && 'max-md:hidden')}>{length}</span>
            )}
          </span>
        )}
      </span>
      {action !== undefined && <span className="flex shrink-0 items-center">{action}</span>}
    </Row>
  );
}

/**
 * Loading rows. Pass `lead` and `action` as the real list does: a number goes
 * away on a phone, a checkbox stays.
 */
export function TrackListSkeleton({
  rows = 6,
  lead = false,
  action = true,
}: {
  rows?: number | undefined;
  lead?: boolean | 'checkbox' | undefined;
  action?: boolean | undefined;
}) {
  return (
    <div aria-hidden>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} data-slot="track-skeleton" className={ROW}>
          {lead !== false && (
            <span className={cn(LEAD, lead !== 'checkbox' && 'max-md:hidden')}>
              <Skeleton className={lead === 'checkbox' ? 'size-5' : 'size-4'} />
            </span>
          )}
          <Skeleton className="size-12 shrink-0 rounded-md" />
          <span className={BODY}>
            <span className={TITLE_BLOCK}>
              <span className="flex h-6 items-center">
                <Skeleton className="h-4 w-1/2" />
              </span>
              <span className="flex h-5 items-center">
                <Skeleton className="h-3 w-1/3" />
              </span>
            </span>
            <span className={DETAILS}>
              <span className={cn(LENGTH, 'flex h-5 items-center md:justify-end')}>
                <Skeleton className="h-3 w-10" />
              </span>
            </span>
          </span>
          {action && <Skeleton className="md:pointer-fine:size-10 size-11 shrink-0 rounded-full" />}
        </div>
      ))}
    </div>
  );
}
