'use client';

import { Heart } from 'lucide-react';

import { fromKeyboard, RemoveSongButton, SongList } from './song-list';
import {
  removeWithUndo,
  useSongPages,
  type ChangeOutcome,
  type SongPage,
  type SongQuery,
  type TakeOutOutcome,
} from './use-song-pages';

import { Command } from '@/components/dashboard/page-header';
import { TrackRow } from '@/components/ui/track-row';
import type { FavoriteView } from '@/lib/services/favorites';

export type FavoriteRow = Omit<FavoriteView, 'createdAt'> & { readonly createdAt: Date | string };

const keyOf = (row: FavoriteRow) => row.id;

export function FavoritesList({
  initial,
  initialQuery,
  takeOut,
  restore,
}: {
  initial: SongPage<FavoriteRow>;
  initialQuery: SongQuery;
  takeOut: (id: string) => Promise<TakeOutOutcome>;
  restore: (undoToken: string) => Promise<ChangeOutcome>;
}) {
  const pages = useSongPages({
    endpoint: '/api/user/favorites',
    keyOf,
    initial,
    initialQuery,
  });

  const removeOne = (id: string) =>
    removeWithUndo({
      remove: pages.remove,
      keys: [id],
      keyOf,
      chunkSize: 1,
      takeOut: () => takeOut(id),
      restore,
      removedMessage: () => 'Removed from favorites',
      restoredMessage: 'Back in favorites',
    });

  return (
    <SongList
      pages={pages}
      keyOf={keyOf}
      searchLabel="Search favorites"
      empty={{
        icon: Heart,
        title: 'Nothing saved yet',
        children: (
          <>
            While a track is playing, run <Command>/favorite add</Command> in Discord to keep it
            here.
          </>
        ),
      }}
      renderRow={(row, { rowProps, moveFocus }) => (
        <TrackRow
          {...rowProps}
          title={row.title}
          author={row.author}
          uri={row.uri}
          cover={row.artworkUrl}
          date={row.createdAt}
          durationMs={row.durationMs}
          action={
            <RemoveSongButton
              title={row.title}
              onClick={(event) => {
                if (fromKeyboard(event)) moveFocus();
                void removeOne(row.id);
              }}
            />
          }
        />
      )}
    />
  );
}
