'use client';

/**
 * "Not like" list manager.
 *
 * The page behind this used to render every dislike a listener had, straight
 * from the server, with one form per row. That is fine at ten rows and hostile
 * at five hundred — the cap — so the list is paged here instead: page one is
 * fetched on mount, "Load more" walks the cursor, and rows can be cleared in
 * bulk rather than one round-trip at a time.
 *
 * Everything goes through the JSON API rather than server actions because the
 * list is now stateful on the client: after a removal the rows already on
 * screen must stay exactly where they are, which a `revalidatePath` refetch of
 * the whole list would undo (and would re-collapse every page the listener has
 * loaded back to the first fifty).
 */
import { ThumbsDown } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import type { ApiResponse } from '@discord-music/shared';

import { EmptyState } from '@/components/dashboard/page-header';
import { ListSkeleton } from '@/components/dashboard/skeletons';
import { TrackRow } from '@/components/dashboard/track-row';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';

/** One rejected song as the API serialises it — `createdAt` crosses as ISO text. */
export interface DislikeRow {
  readonly trackKey: string;
  readonly title: string;
  readonly author: string;
  readonly isrc: string | null;
  readonly source: string;
  readonly createdAt: string;
}

/** Body of `GET /api/user/dislikes`; `total` only comes back on the first page. */
interface DislikePageBody {
  readonly items: readonly DislikeRow[];
  readonly nextCursor: string | null;
  readonly total?: number;
}

const ENDPOINT = '/api/user/dislikes';
const PAGE_SIZE = 50;

/**
 * Hard ceiling the API enforces per listener. Mirrored here only to warn before
 * it bites: hitting it turns the next thumbs-down in Discord into an error, and
 * "why did my 👎 stop working" is a bad way to learn about a limit.
 */
const CAP = 500;
const CAP_WARNING_AT = 450;
/** Keys per bulk request — the remove route's own body cap. */
const BULK_CHUNK = 100;

/** Same-day rejections show a clock, older ones a date — as in History. */
export function formatDislikedAt(iso: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return '';

  const now = new Date();
  const sameDay =
    at.getFullYear() === now.getFullYear() &&
    at.getMonth() === now.getMonth() &&
    at.getDate() === now.getDate();

  return sameDay
    ? at.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : at.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

/** Unwrap the shared `ApiResponse` envelope, turning a failed one into a throw. */
async function requestJson<TData>(input: string, init?: RequestInit): Promise<TData> {
  let response: Response;
  try {
    response = await fetch(input, init);
  } catch {
    throw new Error('Could not reach the server.');
  }

  let body: ApiResponse<TData>;
  try {
    body = (await response.json()) as ApiResponse<TData>;
  } catch {
    throw new Error('The server sent something this page could not read.');
  }

  if (!body.success) throw new Error(body.error.message);
  return body.data;
}

/** Every thrown value reaches the user as a sentence, never as `[object Object]`. */
function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : 'Something went wrong.';
}

/**
 * Two-step confirm for the bulk removal, in the shape `ClearHistoryButton`
 * established: the first press arms, the second commits, and moving away —
 * Escape, a click elsewhere, an emptied selection — disarms. The UI kit has no
 * dialog and one destructive button is a poor reason to add one.
 */
function RemoveSelectedButton({
  count,
  pending,
  onConfirm,
}: {
  readonly count: number;
  readonly pending: boolean;
  readonly onConfirm: () => void;
}) {
  const [armed, setArmed] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!armed) return undefined;
    function onPointerDown(event: MouseEvent | TouchEvent) {
      const node = wrapperRef.current;
      if (node !== null && !node.contains(event.target as Node)) setArmed(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape') setArmed(false);
    }
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [armed]);

  // An armed button whose selection has gone away would delete the *next*
  // selection on a stray click.
  useEffect(() => {
    if (count === 0) setArmed(false);
  }, [count]);

  if (count === 0) return null;

  if (!armed) {
    return (
      <Button
        type="button"
        size="sm"
        variant="destructive"
        onClick={() => {
          setArmed(true);
        }}
      >
        Remove selected ({String(count)})
      </Button>
    );
  }

  return (
    <div ref={wrapperRef} className="flex flex-wrap items-center gap-2">
      <span className="text-muted-foreground text-sm">This cannot be undone.</span>
      <Button type="button" size="sm" variant="destructive" disabled={pending} onClick={onConfirm}>
        {pending ? 'Removing…' : `Yes, remove ${String(count)}`}
      </Button>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={pending}
        onClick={() => {
          setArmed(false);
        }}
      >
        Cancel
      </Button>
    </div>
  );
}

export function DislikesManager() {
  const [rows, setRows] = useState<readonly DislikeRow[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [total, setTotal] = useState<number | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set<string>());
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [bulkPending, setBulkPending] = useState(false);
  const [removingKey, setRemovingKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const selectAllRef = useRef<HTMLInputElement>(null);

  /* ------------------------------------------------------------ first page */
  useEffect(() => {
    const controller = new AbortController();

    requestJson<DislikePageBody>(`${ENDPOINT}?limit=${String(PAGE_SIZE)}`, {
      signal: controller.signal,
    })
      .then((page) => {
        if (controller.signal.aborted) return;
        setRows(page.items);
        setCursor(page.nextCursor);
        setTotal(page.total ?? null);
      })
      .catch((cause: unknown) => {
        if (!controller.signal.aborted) setError(messageOf(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });

    return () => {
      controller.abort();
    };
  }, []);

  /* ------------------------------------------------------------- next page */
  const loadMore = useCallback(() => {
    if (cursor === null) return;
    setError(null);
    setLoadingMore(true);

    requestJson<DislikePageBody>(
      `${ENDPOINT}?cursor=${encodeURIComponent(cursor)}&limit=${String(PAGE_SIZE)}`,
    )
      .then((page) => {
        setRows((current) => [...current, ...page.items]);
        setCursor(page.nextCursor);
        if (page.total !== undefined) setTotal(page.total);
      })
      .catch((cause: unknown) => {
        setError(messageOf(cause));
      })
      .finally(() => {
        setLoadingMore(false);
      });
  }, [cursor]);

  /* -------------------------------------------------------------- removals */
  /**
   * Drop keys from the local list without refetching.
   *
   * A key the server reports as *not* deleted is a key that is not there any
   * more either way, so every requested key leaves the list; only the count
   * follows the server's number, which is the one figure a guess could get
   * visibly wrong.
   */
  const forget = useCallback((keys: readonly string[], removed: number) => {
    const gone = new Set(keys);
    setRows((current) => current.filter((row) => !gone.has(row.trackKey)));
    setSelected((current) => {
      const next = new Set(current);
      for (const key of keys) next.delete(key);
      return next;
    });
    setTotal((current) => (current === null ? null : Math.max(current - removed, 0)));
  }, []);

  const removeOne = useCallback(
    (trackKey: string) => {
      setError(null);
      setRemovingKey(trackKey);

      requestJson<{ removed: boolean }>(`${ENDPOINT}/${encodeURIComponent(trackKey)}`, {
        method: 'DELETE',
      })
        .then((result) => {
          forget([trackKey], result.removed ? 1 : 0);
        })
        .catch((cause: unknown) => {
          setError(messageOf(cause));
        })
        .finally(() => {
          setRemovingKey(null);
        });
    },
    [forget],
  );

  const removeSelected = useCallback(() => {
    const keys = rows.map((row) => row.trackKey).filter((key) => selected.has(key));
    if (keys.length === 0) return;
    setError(null);
    setBulkPending(true);

    // One request per hundred keys, not one per row: the bulk route caps a
    // body at 100 (its own abuse guard), and a select-all across several
    // loaded pages can legitimately exceed that. Chunks run sequentially so
    // a failure stops cleanly — everything already removed stays removed,
    // everything not yet attempted stays on screen.
    void (async () => {
      try {
        for (let start = 0; start < keys.length; start += BULK_CHUNK) {
          const chunk = keys.slice(start, start + BULK_CHUNK);
          const result = await requestJson<{ removed: number }>(`${ENDPOINT}/remove`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ trackKeys: chunk }),
          });
          forget(chunk, result.removed);
        }
      } catch (cause) {
        setError(messageOf(cause));
      } finally {
        setBulkPending(false);
      }
    })();
  }, [forget, rows, selected]);

  /* ------------------------------------------------------------- selection */
  const toggleOne = useCallback((trackKey: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(trackKey)) next.add(trackKey);
      return next;
    });
  }, []);

  const allSelected = rows.length > 0 && rows.every((row) => selected.has(row.trackKey));
  const someSelected = selected.size > 0 && !allSelected;

  const toggleAll = useCallback(() => {
    setSelected(allSelected ? new Set<string>() : new Set(rows.map((row) => row.trackKey)));
  }, [allSelected, rows]);

  // "Some but not all" has no HTML attribute, only a DOM property.
  useEffect(() => {
    if (selectAllRef.current !== null) selectAllRef.current.indeterminate = someSelected;
  }, [someSelected]);

  /* ----------------------------------------------------------------- views */
  if (loading) return <ListSkeleton rows={6} />;

  const busy = bulkPending || loadingMore || removingKey !== null;

  const alert = error !== null && (
    <p role="alert" className="text-destructive text-sm">
      {error}
    </p>
  );

  if (rows.length === 0) {
    return (
      <div className="flex flex-col gap-3">
        <EmptyState icon={ThumbsDown} title="Nothing rejected yet">
          Songs you mark as not liked, in Discord or here, never come back through autoplay.
        </EmptyState>
        {alert}
      </div>
    );
  }

  return (
    <section className="flex flex-col gap-3">
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
          <label className="flex min-h-11 cursor-pointer items-center gap-3 pl-1 font-medium">
            <input
              ref={selectAllRef}
              type="checkbox"
              className="accent-song size-5"
              checked={allSelected}
              disabled={busy}
              onChange={toggleAll}
              aria-label="Select all loaded tracks"
            />
            Select all
          </label>
          <p className="text-muted-foreground">
            {total === null
              ? `${String(rows.length)} rejected track${rows.length === 1 ? '' : 's'}`
              : `${String(rows.length)} of ${String(total)} rejected track${total === 1 ? '' : 's'}`}
          </p>
        </div>
        <RemoveSelectedButton
          count={selected.size}
          pending={bulkPending}
          onConfirm={removeSelected}
        />
      </div>
      {total !== null && total >= CAP_WARNING_AT && (
        <p className="text-muted-foreground text-sm">
          The list is capped at {String(CAP)}. Remove some to make room for new ones.
        </p>
      )}

      <ol className="-mx-2">
        {rows.map((row) => (
          <TrackRow
            key={row.trackKey}
            lead={
              <label className="-m-2 flex size-11 shrink-0 cursor-pointer items-center justify-center">
                <input
                  type="checkbox"
                  className="accent-song size-5"
                  checked={selected.has(row.trackKey)}
                  disabled={busy}
                  onChange={() => {
                    toggleOne(row.trackKey);
                  }}
                  aria-label={`Select ${row.title} by ${row.author}`}
                />
              </label>
            }
            title={row.title}
            author={row.author}
            meta={
              <>
                <Badge variant="outline">{row.source}</Badge>
                <span title={row.createdAt}>{formatDislikedAt(row.createdAt)}</span>
              </>
            }
            action={
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => {
                  removeOne(row.trackKey);
                }}
              >
                {removingKey === row.trackKey ? 'Removing…' : 'Remove'}
              </Button>
            }
          />
        ))}
      </ol>

      {alert}

      {cursor !== null && (
        <Button
          type="button"
          size="sm"
          variant="outline"
          className="self-start"
          disabled={busy}
          onClick={loadMore}
        >
          {loadingMore ? 'Loading…' : 'Load more'}
        </Button>
      )}
    </section>
  );
}
