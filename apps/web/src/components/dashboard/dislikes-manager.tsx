'use client';

/**
 * The disliked songs: the shared song list plus selecting several to remove.
 */
import { ThumbsDown } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { fromKeyboard, RemoveSongButton, SongList } from './song-list';
import {
  removeWithUndo,
  useSongPages,
  type ChangeOutcome,
  type SongPage,
  type SongQuery,
  type TakeOutOutcome,
} from './use-song-pages';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { TrackRow } from '@/components/ui/track-row';
import type { DislikeView } from '@/lib/services/dislikes';
import { artistName } from '@/lib/utils';

export type DislikeRow = Omit<DislikeView, 'createdAt'> & { readonly createdAt: Date | string };

/**
 * The most dislikes one person can have. Warned about before it bites: at the
 * cap the next thumbs-down in Discord fails.
 */
const CAP = 500;
const CAP_WARNING_AT = 450;
/** Songs one removal request may name. */
const BULK_CHUNK = 100;

const SOURCES: Record<string, string> = {
  button: 'Player button',
  command: 'Discord command',
  dashboard: 'Dashboard',
};

const keyOf = (row: DislikeRow) => row.trackKey;

export function DislikesManager({
  initial,
  initialQuery,
  takeOut,
  restore,
}: {
  initial: SongPage<DislikeRow>;
  initialQuery: SongQuery;
  takeOut: (trackKeys: string[]) => Promise<TakeOutOutcome>;
  restore: (undoToken: string) => Promise<ChangeOutcome>;
}) {
  const pages = useSongPages({ endpoint: '/api/user/dislikes', keyOf, initial, initialQuery });
  const { rows, fullTotal } = pages;
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const selectAll = useRef<HTMLInputElement>(null);

  // A song a new search no longer lists must not stay selected out of sight.
  useEffect(() => {
    setSelected((current) => {
      const listed = rows.map(keyOf).filter((key) => current.has(key));
      return listed.length === current.size ? current : new Set(listed);
    });
  }, [rows]);

  const chosen = rows.map(keyOf).filter((key) => selected.has(key));
  const allSelected = rows.length > 0 && chosen.length === rows.length;
  const someSelected = chosen.length > 0 && !allSelected;
  // "Some but not all" has no HTML attribute, only a DOM property.
  useEffect(() => {
    if (selectAll.current !== null) selectAll.current.indeterminate = someSelected;
  });

  const removeSongs = (keys: readonly string[]) =>
    removeWithUndo({
      remove: pages.remove,
      keys,
      keyOf,
      chunkSize: BULK_CHUNK,
      takeOut,
      restore,
      removedMessage: (count) =>
        count === 1 ? 'Removed from Disliked' : `Removed ${String(count)} songs from Disliked`,
      restoredMessage: 'Back in Disliked',
    });

  const toggle = (key: string) => {
    setSelected((current) => {
      const next = new Set(current);
      if (!next.delete(key)) next.add(key);
      return next;
    });
  };

  return (
    <SongList
      pages={pages}
      keyOf={keyOf}
      searchLabel="Search disliked songs"
      empty={{
        icon: ThumbsDown,
        title: 'Nothing disliked yet',
        children: 'Songs you dislike, in Discord or here, never come back through autoplay.',
      }}
      lead={
        <label className="flex min-h-11 cursor-pointer items-center gap-3 pl-1 font-medium">
          <input
            ref={selectAll}
            type="checkbox"
            className="accent-brand size-5"
            checked={allSelected}
            disabled={rows.length === 0}
            onChange={() => {
              setSelected(new Set(allSelected ? [] : rows.map(keyOf)));
            }}
          />
          {/* The rest of a long list is not loaded, so not selected either. */}
          {pages.nextCursor === null ? 'Select all' : `Select the ${String(rows.length)} loaded`}
        </label>
      }
      actions={(toList) =>
        chosen.length > 0 && (
          <Button
            type="button"
            size="sm"
            variant="destructive"
            onClick={(event) => {
              // This button goes away with the selection, so focus needs a home.
              if (fromKeyboard(event)) toList();
              setSelected(new Set());
              void removeSongs(chosen);
            }}
          >
            Remove selected ({String(chosen.length)})
          </Button>
        )
      }
      note={
        fullTotal !== null &&
        fullTotal >= CAP_WARNING_AT && (
          <p className="text-muted-foreground text-sm">
            The list is capped at {String(CAP)}. Remove some to make room for new ones.
          </p>
        )
      }
      renderRow={(row, { rowProps, moveFocus }) => (
        <TrackRow
          {...rowProps}
          lead={
            <label className="-m-2 flex size-11 shrink-0 cursor-pointer items-center justify-center">
              <input
                type="checkbox"
                className="accent-brand size-5"
                checked={selected.has(row.trackKey)}
                onChange={() => {
                  toggle(row.trackKey);
                }}
                aria-label={`Select ${row.title} by ${artistName(row.author)}`}
              />
            </label>
          }
          title={row.title}
          author={row.author}
          cover={null}
          meta={<Badge variant="outline">{SOURCES[row.source] ?? row.source}</Badge>}
          date={row.createdAt}
          action={
            <RemoveSongButton
              title={row.title}
              onClick={(event) => {
                if (fromKeyboard(event)) moveFocus();
                void removeSongs([row.trackKey]);
              }}
            />
          }
        />
      )}
    />
  );
}
