'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useLayoutEffect, useRef, useState, type FocusEvent } from 'react';

import type { ApiResponse } from '@discord-music/shared';

import { useToastedAction } from './resync-button';

import { AppLink } from '@/components/navigation/app-link';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import type { ActionResult } from '@/lib/action-result';
import type { PlaylistsPage } from '@/lib/services/playlist-pages';

type Spotify = PlaylistsPage['spotify'];
type Item = Extract<NonNullable<Spotify['imports']>, { status: 'ready' }>['items'][number];
type ImportAction = (spotifyId: string) => Promise<ActionResult>;

const FIRST = 12;
const BLOCKED = 'Spotify only allows importing playlists you own or collaborate on.';
const LOAD_FAILED = 'Could not load your Spotify playlists.';

type Asked =
  | { status: 'loading' }
  | { status: 'done'; items: readonly Item[] }
  | { status: 'failed'; message: string };

/**
 * Asks Spotify from the browser when the server did not wait for the answer, and
 * again whenever the server sends a new `imports` that is still slow. The rows
 * of the last answer stay until the next one arrives.
 */
function useAskedImports(imports: NonNullable<Spotify['imports']>) {
  const [asked, setAsked] = useState<Asked>({ status: 'loading' });
  const [round, setRound] = useState(0);

  useEffect(() => {
    // Kept for when a later render finds Spotify slow.
    if (imports.status === 'ready') setAsked({ status: 'done', items: imports.items });
    if (imports.status !== 'slow') return;
    const abort = new AbortController();
    setAsked((old) => (old.status === 'done' ? old : { status: 'loading' }));
    void (async () => {
      let next: Asked = { status: 'failed', message: LOAD_FAILED };
      try {
        const response = await fetch('/api/spotify/playlists', { signal: abort.signal });
        const body = (await response.json()) as ApiResponse<readonly Item[]>;
        next = body.success
          ? { status: 'done', items: body.data }
          : { status: 'failed', message: body.error.message };
      } catch {
        // Offline, or an answer that is not JSON.
      }
      if (abort.signal.aborted) return;
      setAsked((old) => (next.status === 'failed' && old.status === 'done' ? old : next));
    })();
    return () => {
      abort.abort();
    };
  }, [imports, round]);

  const retry = () => {
    setRound((n) => n + 1);
  };
  /** An imported row goes at once; the next answer replaces the list anyway. */
  const drop = (spotifyId: string) => {
    setAsked((old) =>
      old.status === 'done'
        ? { status: 'done', items: old.items.filter((item) => item.spotifyId !== spotifyId) }
        : old,
    );
  };
  return { asked, retry, drop };
}

const rowButtons = (root: HTMLElement | null) => [
  ...(root?.querySelectorAll<HTMLButtonElement>('[data-import]') ?? []),
];

/**
 * Rows and buttons here come and go with the answers. When the one with keyboard
 * focus goes, focus moves to the row now in its place, or else to the list.
 */
function useKeptFocus() {
  const root = useRef<HTMLDivElement>(null);
  const held = useRef<{ element: HTMLElement; row: number } | null>(null);

  useLayoutEffect(() => {
    const last = held.current;
    if (last === null) return;
    const buttons = rowButtons(root.current);
    if (last.element.isConnected) {
      // Rows above may have gone since it was focused.
      last.row = buttons.indexOf(last.element as HTMLButtonElement);
      return;
    }
    held.current = null;
    if (document.activeElement !== document.body) return;
    const near =
      last.row < 0
        ? undefined
        : [...buttons.slice(last.row), ...buttons.slice(0, last.row).reverse()].find(
            (button) => !button.disabled,
          );
    // Somebody may have scrolled on while the import ran.
    (near ?? root.current)?.focus({ preventScroll: true });
  });

  return {
    ref: root,
    onFocus: ({ target }: FocusEvent<HTMLElement>) => {
      held.current = {
        element: target,
        row: rowButtons(root.current).indexOf(target as HTMLButtonElement),
      };
    },
    onBlur: ({ currentTarget, relatedTarget }: FocusEvent<HTMLElement>) => {
      // No target can mean the element was removed, so only a move away counts.
      if (relatedTarget !== null && !currentTarget.contains(relatedTarget)) held.current = null;
    },
  };
}

function Row({
  item,
  action,
  onImported,
}: {
  item: Item;
  action: ImportAction;
  onImported: () => void;
}) {
  const [pending, start] = useToastedAction(() => action(item.spotifyId), onImported);
  const reasonId = `blocked-${item.spotifyId}`;
  const details = [
    item.owner,
    item.trackCount > 0
      ? `${String(item.trackCount)} ${item.trackCount === 1 ? 'song' : 'songs'}`
      : null,
  ].filter((part) => part !== null);

  return (
    <li className="flex items-center gap-4">
      <span className="min-w-0 flex-1">
        <span className="block truncate font-medium">{item.name}</span>
        {details.length > 0 && (
          <span className="text-muted-foreground block truncate text-sm">{details.join(', ')}</span>
        )}
        {item.importBlocked && (
          <span id={reasonId} className="text-muted-foreground block text-sm">
            {BLOCKED}
          </span>
        )}
      </span>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-import
        className="aria-disabled:opacity-50"
        disabled={item.importBlocked}
        aria-disabled={pending || undefined}
        aria-busy={pending || undefined}
        aria-label={`${pending ? 'Importing…' : 'Import'} ${item.name}`}
        aria-describedby={item.importBlocked ? reasonId : undefined}
        onClick={start}
      >
        {pending ? 'Importing…' : 'Import'}
      </Button>
    </li>
  );
}

function Failed({ message, retry }: { message: string; retry: () => void }) {
  return (
    <div className="flex flex-col items-start gap-2">
      <p role="alert" className="text-destructive text-sm">
        {message}
      </p>
      <Button type="button" variant="outline" onClick={retry}>
        Try again
      </Button>
    </div>
  );
}

function ImportList({
  imports,
  action,
}: {
  imports: NonNullable<Spotify['imports']>;
  action: ImportAction;
}) {
  const router = useRouter();
  const { asked, retry, drop } = useAskedImports(imports);
  const [all, setAll] = useState(false);
  const kept = useKeptFocus();
  const showedAll = useRef(false);

  // The "Show all" button goes away, so move on to the first row it revealed.
  useEffect(() => {
    if (!all || showedAll.current) return;
    showedAll.current = true;
    rowButtons(kept.ref.current)[FIRST]?.focus();
  }, [all, kept.ref]);

  const content = () => {
    if (imports.status === 'failed') {
      return (
        <Failed
          message={imports.message}
          retry={() => {
            router.refresh();
          }}
        />
      );
    }
    if (imports.status === 'slow' && asked.status === 'failed') {
      return <Failed message={asked.message} retry={retry} />;
    }
    if (imports.status === 'slow' && asked.status !== 'done') {
      return (
        <div role="status" className="flex w-full flex-col gap-3">
          <span className="sr-only">Loading your Spotify playlists…</span>
          <Skeleton className="h-11 w-full" />
          <Skeleton className="h-11 w-full" />
        </div>
      );
    }
    const source =
      imports.status === 'ready' ? imports.items : asked.status === 'done' ? asked.items : [];
    const items = source.filter((item) => item.importedPlaylistId === null);
    return (
      <>
        {items.length === 0 ? (
          <p className="text-muted-foreground">All your Spotify playlists are already imported.</p>
        ) : (
          <ul className="grid w-full grid-cols-1 gap-x-10 gap-y-3 lg:grid-cols-2">
            {(all ? items : items.slice(0, FIRST)).map((item) => (
              <Row
                key={item.spotifyId}
                item={item}
                action={action}
                onImported={() => {
                  drop(item.spotifyId);
                }}
              />
            ))}
          </ul>
        )}
        {!all && items.length > FIRST && (
          <Button
            type="button"
            variant="outline"
            onClick={() => {
              setAll(true);
            }}
          >
            Show all {String(items.length)}
          </Button>
        )}
      </>
    );
  };

  return (
    <div {...kept} tabIndex={-1} className="flex flex-col items-start gap-3">
      {content()}
    </div>
  );
}

/** Playlists in the linked Spotify account that are not imported yet. */
export function SpotifyImports({ spotify, action }: { spotify: Spotify; action: ImportAction }) {
  if (!spotify.linked || spotify.imports === null) {
    return (
      <p className="text-muted-foreground">
        To import your Spotify playlists,{' '}
        <AppLink
          href="/dashboard/settings"
          className="text-foreground inline-flex min-h-11 items-center underline underline-offset-4"
        >
          connect Spotify in Settings
        </AppLink>
        .
      </p>
    );
  }

  return (
    <section aria-labelledby="spotify-imports" className="flex flex-col gap-4">
      <div>
        <h2 id="spotify-imports" className="text-lg font-semibold tracking-tight">
          Import from Spotify
        </h2>
        <p className="text-muted-foreground mt-1 max-w-[66ch] break-words">
          Linked as {spotify.displayName ?? 'your Spotify account'}. Imports go to the Spotify
          folder.
        </p>
      </div>
      <ImportList imports={spotify.imports} action={action} />
    </section>
  );
}
