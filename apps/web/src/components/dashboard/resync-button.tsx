'use client';

import { RefreshCw } from 'lucide-react';
import { useId, useRef, useTransition } from 'react';

import { attempt } from './use-song-pages';

import { Button } from '@/components/ui/button';
import { LocalDate } from '@/components/ui/local-date';
import { toast } from '@/components/ui/toast';
import type { ActionResult } from '@/lib/action-result';
import type { PlaylistSyncInfo } from '@/lib/services/playlists';
import { cn } from '@/lib/utils';

/** Longer messages than this need more time to be read. */
const LONG_MESSAGE = 60;

/** Toast what an action reported; a failure can offer to run it again. */
export function toastResult(result: ActionResult, retry?: () => void): void {
  if (result.status === 'idle') return;
  toast[result.status](result.message, {
    ...(result.message.length > LONG_MESSAGE && { duration: 10_000 }),
    ...(result.status === 'error' &&
      retry !== undefined && { action: { label: 'Try again', onClick: retry } }),
  });
}

/**
 * Run a server action and toast its result, one run at a time. A lost
 * connection becomes an error toast too.
 */
export function useToastedAction(run: () => Promise<ActionResult>, onSuccess?: () => void) {
  const [pending, startTransition] = useTransition();
  const running = useRef(false);
  const start = () => {
    if (running.current) return;
    running.current = true;
    startTransition(async () => {
      try {
        const result: ActionResult = await attempt(run);
        toastResult(result, start);
        if (result.status === 'success') onSuccess?.();
      } finally {
        running.current = false;
      }
    });
  };
  return [pending, start] as const;
}

/** When a playlist was last synced from Spotify, and the button to do it again. */
export function ResyncButton({
  playlistId,
  name,
  sync,
  action,
  className,
}: {
  playlistId: string;
  name: string;
  sync: PlaylistSyncInfo;
  action: (playlistId: string) => Promise<ActionResult>;
  className?: string | undefined;
}) {
  const [pending, start] = useToastedAction(() => action(playlistId));
  const reasonId = useId();
  const reason = sync.allowed ? null : sync.reason;

  return (
    <div className={cn('flex min-w-0 flex-col items-start gap-1.5', className)}>
      <p className="text-muted-foreground text-sm">
        {sync.lastSyncedAt === null ? (
          'Not synced yet'
        ) : (
          <>
            Synced <LocalDate date={sync.lastSyncedAt} />
          </>
        )}
      </p>
      {/* Not `disabled` while running, or keyboard focus would be lost. */}
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="aria-disabled:opacity-50"
        disabled={!sync.allowed}
        aria-disabled={pending || undefined}
        aria-busy={pending || undefined}
        aria-label={pending ? `Syncing… ${name}` : `Re-sync ${name}`}
        aria-describedby={reason === null ? undefined : reasonId}
        onClick={start}
      >
        <RefreshCw aria-hidden className={cn(pending && 'animate-spin')} />
        {pending ? 'Syncing…' : 'Re-sync'}
      </Button>
      {reason !== null && (
        <p id={reasonId} className="text-muted-foreground break-words text-sm">
          {reason}
        </p>
      )}
    </div>
  );
}
