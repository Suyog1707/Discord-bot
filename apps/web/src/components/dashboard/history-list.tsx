'use client';

import { History } from 'lucide-react';
import { useState } from 'react';

import { fromKeyboard, RemoveSongButton, SongList } from './song-list';
import {
  attempt,
  useSongPages,
  type ChangeOutcome,
  type SongPage,
  type SongQuery,
} from './use-song-pages';

import { Command } from '@/components/dashboard/page-header';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { toast } from '@/components/ui/toast';
import { TrackRow } from '@/components/ui/track-row';
import type { HistoryEntry } from '@/lib/services/history';
import { artistName } from '@/lib/utils';

export type HistoryRow = Omit<HistoryEntry, 'playedAt'> & { readonly playedAt: Date | string };

const keyOf = (row: HistoryRow) => row.id;

interface Asked {
  readonly row: HistoryRow;
  readonly moveFocus: (() => void) | null;
  readonly open: boolean;
}

export function HistoryList({
  initial,
  initialQuery,
  removeEntry,
  clearAll,
}: {
  initial: SongPage<HistoryRow>;
  initialQuery: SongQuery;
  removeEntry: (id: string) => Promise<ChangeOutcome>;
  clearAll: () => Promise<ChangeOutcome>;
}) {
  const pages = useSongPages({ endpoint: '/api/user/history', keyOf, initial, initialQuery });
  // The row stays after closing, so the text does not change as the dialog leaves.
  const [asked, setAsked] = useState<Asked | null>(null);

  const remove = async ({ row, moveFocus }: Asked) => {
    const outcome = await attempt(() => removeEntry(row.id));
    if (outcome.status === 'error') return outcome;
    moveFocus?.();
    pages.remove([row.id]).confirm();
    toast.success('Removed from your history');
    return undefined;
  };

  const clear = async (toList: () => void) => {
    const outcome = await attempt(clearAll);
    if (outcome.status === 'error') return outcome;
    // The button that opened the dialog goes away with the rows.
    toList();
    pages.clear();
    toast.success('History cleared');
    return undefined;
  };

  return (
    <>
      <SongList
        pages={pages}
        keyOf={keyOf}
        searchLabel="Search history"
        empty={{
          icon: History,
          title: 'Nothing listened to yet',
          children: (
            <>
              Play something in Discord with <Command>/play</Command>. Once a track passes its
              halfway point it lands here.
            </>
          ),
        }}
        actions={(toList) => (
          <ConfirmDialog
            title="Clear your whole history?"
            description="This deletes your whole history, including any songs a search is hiding. It cannot be undone."
            confirmLabel="Clear history"
            onConfirm={() => clear(toList)}
            trigger={
              <Button type="button" size="sm" variant="destructive">
                Clear all
              </Button>
            }
          />
        )}
        renderRow={(row, { rowProps, moveFocus }) => (
          <TrackRow
            {...rowProps}
            title={row.title}
            author={row.author}
            uri={row.uri}
            cover={row.artworkUrl}
            date={row.playedAt}
            durationMs={row.durationMs}
            action={
              <RemoveSongButton
                title={row.title}
                onClick={(event) => {
                  setAsked({ row, open: true, moveFocus: fromKeyboard(event) ? moveFocus : null });
                }}
              />
            }
          />
        )}
      />

      <ConfirmDialog
        title="Remove this song from your history?"
        description={
          asked === null
            ? undefined
            : `This deletes all your plays of "${asked.row.title}" by ${artistName(asked.row.author)}, which also lowers the server's play counts. It cannot be undone.`
        }
        confirmLabel="Remove"
        open={asked?.open === true}
        onOpenChange={(open) => {
          setAsked((current) => (current === null ? null : { ...current, open }));
        }}
        onConfirm={() => (asked === null ? undefined : remove(asked))}
      />
    </>
  );
}
