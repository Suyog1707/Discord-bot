'use client';

/** A playlist's songs: searched, sorted and paged over the whole playlist. */
import { ListMusic } from 'lucide-react';

import { fromKeyboard, RemoveSongButton, SongList } from './song-list';
import {
  removeWithUndo,
  useSongPages,
  type ChangeOutcome,
  type SongPage,
  type SongQuery,
  type SortSet,
  type TakeOutOutcome,
} from './use-song-pages';

import { Command } from '@/components/dashboard/page-header';
import { Badge } from '@/components/ui/badge';
import { toast } from '@/components/ui/toast';
import { TrackRow } from '@/components/ui/track-row';
import {
  DEFAULT_PLAYLIST_SORT,
  parsePlaylistQuery,
  PLAYLIST_SORT_OPTIONS,
  type PlaylistSort,
} from '@/lib/playlist-sort';
import type { PlaylistTrackView } from '@/lib/services/playlist-pages';

const SORTS: SortSet<PlaylistSort> = {
  parse: parsePlaylistQuery,
  defaultSort: DEFAULT_PLAYLIST_SORT,
  options: PLAYLIST_SORT_OPTIONS,
};

const keyOf = (row: PlaylistTrackView) => row.id;

/**
 * The latest successful removal of each playlist. Only it keeps its Undo: taking
 * two back in the wrong order could swap neighbouring songs.
 */
const latestRemoval = new Map<string, { order: number; toastId: string }>();
/** Counts removals as they start, so a late answer cannot pass for the latest. */
let removals = 0;

interface Props {
  playlistId: string;
  /** Whether the playlist comes from Spotify. */
  fromSpotify: boolean;
  initial: SongPage<PlaylistTrackView>;
  initialQuery: SongQuery<PlaylistSort>;
  takeOut: (trackId: string) => Promise<TakeOutOutcome>;
  restore: (undoToken: string) => Promise<ChangeOutcome>;
}

/** A re-sync changes the songs behind the list, so a new sync time starts it over. */
export function PlaylistSongs({ syncedAt, ...props }: Props & { syncedAt: Date | string | null }) {
  const version = syncedAt === null ? '' : String(new Date(syncedAt).getTime());
  return <Songs key={version} version={version} {...props} />;
}

function Songs({
  playlistId,
  fromSpotify,
  initial,
  initialQuery,
  takeOut,
  restore,
  version,
}: Props & { version: string }) {
  const pages = useSongPages({
    endpoint: `/api/playlist/${encodeURIComponent(playlistId)}/tracks`,
    keyOf,
    initial,
    initialQuery,
    sorts: SORTS,
    version,
  });
  const numbered = pages.shown.sort === 'position' && pages.shown.q === '';

  const removeOne = async (row: PlaylistTrackView) => {
    const order = ++removals;
    const comesBack = fromSpotify && row.fromSpotify;
    const note = comesBack ? ' It comes back on the next re-sync if it is still on Spotify.' : '';
    const id = await removeWithUndo({
      remove: pages.remove,
      keys: [row.id],
      keyOf,
      chunkSize: 1,
      takeOut: () => takeOut(row.id),
      restore,
      removedMessage: () => `Removed “${row.title}”.${note}`,
      restoredMessage: 'Back in the playlist.',
      duration: comesBack ? 10_000 : undefined,
      onUndoAgain: (toastId) => {
        // Another song was removed while the Undo was failing.
        if (latestRemoval.get(playlistId)?.order === order) {
          latestRemoval.set(playlistId, { order, toastId });
        } else {
          toast.dismiss(toastId);
        }
      },
    });
    if (id === undefined) return;
    const latest = latestRemoval.get(playlistId);
    // A song removed after this one has already gone: its Undo stays.
    if (latest !== undefined && latest.order > order) {
      toast.dismiss(id);
      return;
    }
    if (latest !== undefined) toast.dismiss(latest.toastId);
    latestRemoval.set(playlistId, { order, toastId: id });
  };

  return (
    <SongList
      pages={pages}
      keyOf={keyOf}
      searchLabel="Search this playlist"
      empty={{
        icon: ListMusic,
        title: 'No tracks yet',
        children: (
          <>
            While a song is playing in Discord, add it here with <Command>/playlist add</Command>.
          </>
        ),
      }}
      renderRow={(row, { rowProps, moveFocus }) => (
        <TrackRow
          {...rowProps}
          // The row's place in the loaded list, so it stays right after a removal.
          {...(numbered && { lead: rowProps['data-index'] + 1 })}
          title={row.title}
          author={row.author}
          uri={row.uri}
          cover={row.artworkUrl}
          {...(fromSpotify &&
            !row.fromSpotify && { meta: <Badge variant="outline">Added by you</Badge> })}
          durationMs={row.durationMs}
          action={
            <RemoveSongButton
              title={row.title}
              onClick={(event) => {
                if (fromKeyboard(event)) moveFocus();
                void removeOne(row);
              }}
            />
          }
        />
      )}
    />
  );
}
