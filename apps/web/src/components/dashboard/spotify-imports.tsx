'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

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

/** Asks Spotify from the browser when the server did not wait for the answer. */
function useAskedImports(slow: boolean) {
  const [asked, setAsked] = useState<Asked>({ status: 'loading' });
  const [round, setRound] = useState(0);
  const have = asked.status === 'done';

  useEffect(() => {
    if (!slow || have) return;
    const abort = new AbortController();
    setAsked({ status: 'loading' });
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
      if (!abort.signal.aborted) setAsked(next);
    })();
    return () => {
      abort.abort();
    };
  }, [slow, have, round]);

  const retry = () => {
    setRound((n) => n + 1);
  };
  return [asked, retry] as const;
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
  const [asked, retry] = useAskedImports(imports.status === 'slow');
  const [imported, setImported] = useState<ReadonlySet<string>>(new Set());
  const [all, setAll] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  const showedAll = useRef(false);

  // The "Show all" button goes away, so move on to the first row it revealed.
  useEffect(() => {
    if (!all || showedAll.current) return;
    showedAll.current = true;
    list.current?.querySelectorAll<HTMLElement>('[data-import]').item(FIRST).focus();
  }, [all]);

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

  let items: readonly Item[];
  if (imports.status === 'ready') {
    items = imports.items;
  } else if (asked.status === 'done') {
    // This copy is not refreshed by the server, so imported rows are dropped here.
    items = asked.items.filter((item) => !imported.has(item.spotifyId));
  } else if (asked.status === 'failed') {
    return <Failed message={asked.message} retry={retry} />;
  } else {
    return (
      <div role="status" className="flex flex-col gap-3">
        <span className="sr-only">Loading your Spotify playlists…</span>
        <Skeleton className="h-11 w-full" />
        <Skeleton className="h-11 w-full" />
      </div>
    );
  }
  items = items.filter((item) => item.importedPlaylistId === null);
  const shown = all ? items : items.slice(0, FIRST);

  /** Keep keyboard focus nearby when the row with it is about to go. */
  const moveOn = (spotifyId: string) => {
    setImported((old) => new Set(old).add(spotifyId));
    const active = document.activeElement;
    const buttons = [...(list.current?.querySelectorAll<HTMLButtonElement>('[data-import]') ?? [])];
    const at = shown.findIndex((item) => item.spotifyId === spotifyId);
    if (active !== document.body && active !== buttons[at]) return;
    const next = [...buttons.slice(at + 1), ...buttons.slice(0, at).reverse()].find(
      (button) => !button.disabled,
    );
    (next ?? list.current)?.focus();
  };

  return (
    <div ref={list} tabIndex={-1} className="flex flex-col items-start gap-3">
      {items.length === 0 ? (
        <p className="text-muted-foreground">All your Spotify playlists are already imported.</p>
      ) : (
        <ul className="grid w-full grid-cols-1 gap-x-10 gap-y-3 lg:grid-cols-2">
          {shown.map((item) => (
            <Row
              key={item.spotifyId}
              item={item}
              action={action}
              onImported={() => {
                moveOn(item.spotifyId);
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
