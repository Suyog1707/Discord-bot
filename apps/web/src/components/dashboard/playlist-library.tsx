'use client';

import { FolderOpen, ListMusic, SearchX } from 'lucide-react';
import { useSearchParams } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import { PlaylistCard } from './playlist-card';
import { toastResult } from './resync-button';
import { attempt } from './use-song-pages';

import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { EmptyState } from '@/components/ui/empty-state';
import { SearchInput } from '@/components/ui/search-input';
import { Select } from '@/components/ui/select';
import type { ActionResult } from '@/lib/action-result';
import {
  findPlaylists,
  groupByFolder,
  libraryUrl,
  LIBRARY_SORT_OPTIONS,
  parseLibraryQuery,
  type LibraryQuery,
  type LibrarySort,
} from '@/lib/playlist-library';
import type { PlaylistCard as Playlist } from '@/lib/services/playlists';

/**
 * The query, kept in the address. Back and links to this same page change the
 * address without remounting, so it is read again when they do.
 */
function useLibraryQuery(initial: LibraryQuery) {
  const [query, setQuery] = useState(initial);
  const searchParams = useSearchParams();
  const path = useRef<string | null>(null);

  useEffect(() => {
    path.current ??= window.location.pathname;
    const follow = () => {
      if (window.location.pathname !== path.current) return;
      const next = parseLibraryQuery(
        Object.fromEntries(new URLSearchParams(window.location.search)),
      );
      setQuery((old) => (old.q === next.q && old.sort === next.sort ? old : next));
    };
    follow();
    window.addEventListener('popstate', follow);
    return () => {
      window.removeEventListener('popstate', follow);
    };
  }, [searchParams]);

  const change = (patch: Partial<LibraryQuery>) => {
    const next = parseLibraryQuery({ ...query, ...patch });
    setQuery(next);
    // `null` state, so Next keeps its own history entry and sees the new URL.
    window.history.replaceState(null, '', libraryUrl(window.location.pathname, next));
  };

  return [query, change] as const;
}

export function PlaylistLibrary({
  playlists,
  initialQuery,
  duplicate,
  remove,
  resync,
}: {
  playlists: readonly Playlist[];
  initialQuery: LibraryQuery;
  duplicate: (playlistId: string) => Promise<ActionResult>;
  remove: (playlistId: string) => Promise<ActionResult>;
  resync: (playlistId: string) => Promise<ActionResult>;
}) {
  const [query, setQuery] = useLibraryQuery(initialQuery);
  const [searched, setSearched] = useState(false);
  const [target, setTarget] = useState<Playlist | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [removed, setRemoved] = useState<ReadonlySet<string>>(new Set());
  /** Card to focus after a delete; `null` is the list itself. */
  const [focus, setFocus] = useState<{ id: string | null } | null>(null);
  const root = useRef<HTMLDivElement>(null);

  const all = playlists.filter((playlist) => !removed.has(playlist.id));
  const found = findPlaylists(all, query);
  const groups = groupByFolder(found);
  const count = found.length;

  useEffect(() => {
    if (focus === null) return;
    let timer: ReturnType<typeof setTimeout>;
    const apply = () => {
      // A closing dialog holds on to focus until it is gone.
      if (document.querySelector('[role="alertdialog"]') !== null) {
        timer = setTimeout(apply, 50);
        return;
      }
      const card =
        focus.id === null
          ? null
          : root.current?.querySelector<HTMLElement>(`[data-playlist="${focus.id}"] [data-name]`);
      (card ?? root.current)?.focus();
      setFocus(null);
    };
    timer = setTimeout(apply, 0);
    return () => {
      clearTimeout(timer);
    };
  }, [focus]);

  const confirmDelete = async () => {
    if (target === null) return;
    const result: ActionResult = await attempt(() => remove(target.id));
    // The dialog stays open and shows why.
    if (result.status === 'error') return result;
    const shown = groups.flatMap((group) => group.playlists);
    const at = shown.findIndex((playlist) => playlist.id === target.id);
    setFocus({ id: (shown[at + 1] ?? shown[at - 1])?.id ?? null });
    setRemoved((old) => new Set(old).add(target.id));
    toastResult(result);
    return result;
  };

  return (
    <div ref={root} tabIndex={-1} className="flex flex-col gap-6">
      <p role="status" className="sr-only">
        {searched ? `${String(count)} ${count === 1 ? 'playlist matches' : 'playlists match'}` : ''}
      </p>

      {all.length === 0 ? (
        <EmptyState icon={ListMusic} title="No playlists yet">
          Create your first one with New playlist, or import one from a file or from Spotify.
        </EmptyState>
      ) : (
        <div className="flex flex-wrap gap-2">
          <SearchInput
            value={query.q}
            onSearch={(q) => {
              setSearched(true);
              setQuery({ q });
            }}
            label="Search playlists"
            placeholder="Search playlists"
            className="min-w-56 flex-1"
          />
          <Select
            aria-label="Sort"
            options={LIBRARY_SORT_OPTIONS}
            value={query.sort}
            onValueChange={(sort) => {
              setQuery({ sort: sort as LibrarySort });
            }}
            className="w-full sm:w-52"
          />
        </div>
      )}

      {all.length > 0 && count === 0 && (
        <EmptyState
          icon={SearchX}
          title="No playlists match"
          action={
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setSearched(true);
                setQuery({ q: '' });
                // This button is about to go.
                root.current?.querySelector<HTMLElement>('input[type="search"]')?.focus();
              }}
            >
              Clear
            </Button>
          }
        />
      )}

      {groups.map(({ folder, playlists: group }) => (
        <section key={folder ?? ''} className="flex flex-col gap-4">
          {folder === null ? (
            <h2 className="sr-only">Your playlists</h2>
          ) : (
            <h2 className="flex min-w-0 items-center gap-2.5 text-lg font-semibold tracking-tight">
              <FolderOpen aria-hidden className="text-muted-foreground size-5 shrink-0" />
              <span className="truncate">{folder}</span>
            </h2>
          )}
          <ul className="cover-grid">
            {group.map((playlist) => (
              <PlaylistCard
                key={playlist.id}
                playlist={playlist}
                duplicate={duplicate}
                resync={resync}
                onDelete={() => {
                  setTarget(playlist);
                  setConfirming(true);
                }}
              />
            ))}
          </ul>
        </section>
      ))}

      <ConfirmDialog
        title={`Delete “${target?.name ?? ''}”?`}
        description="The playlist and its song list are removed. This cannot be undone."
        confirmLabel="Delete"
        open={confirming}
        onOpenChange={setConfirming}
        onConfirm={confirmDelete}
      />
    </div>
  );
}
