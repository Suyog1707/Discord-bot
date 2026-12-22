import type { ReactNode } from 'react';

import { Cover } from '@/components/cover';
import { cn } from '@/lib/utils';

/**
 * One song in any list: queue, playlist, favorites, history, not like, charts.
 *
 * On a phone the details drop below the title instead of squeezing it, and the
 * position number goes away.
 */
export function TrackRow({
  lead,
  title,
  author,
  uri,
  cover,
  meta,
  action,
}: {
  /** Position number or a checkbox. */
  lead?: ReactNode;
  title: string;
  author: string;
  uri?: string | null;
  cover?: string | null;
  meta?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <li className="hover:bg-accent flex items-center gap-3 rounded-lg px-2 py-1.5 transition-colors">
      {lead !== undefined && (
        <span
          className={cn(
            'text-muted-foreground flex w-7 shrink-0 justify-end text-sm tabular-nums',
            typeof lead === 'number' && 'max-md:hidden',
          )}
        >
          {lead}
        </span>
      )}
      {cover !== undefined && <Cover url={cover} />}
      <span className="flex min-w-0 flex-1 flex-col md:flex-row md:items-center md:gap-4">
        <span className="min-w-0 flex-1">
          <span className="block truncate font-medium">
            {uri != null ? (
              <a
                href={uri}
                target="_blank"
                rel="noreferrer noopener"
                className="underline-offset-4 hover:underline"
              >
                {title}
              </a>
            ) : (
              title
            )}
          </span>
          <span className="text-muted-foreground block truncate text-sm">{author}</span>
        </span>
        {meta !== undefined && (
          <span className="text-muted-foreground flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm tabular-nums">
            {meta}
          </span>
        )}
      </span>
      {action !== undefined && <span className="flex shrink-0 items-center">{action}</span>}
    </li>
  );
}
