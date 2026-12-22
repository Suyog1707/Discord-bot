import { Copy, Download, FolderOpen, ListMusic, Plus, RefreshCw, Search } from 'lucide-react';
import type { Metadata } from 'next';
import { AppLink } from '@/components/navigation/app-link';
import { revalidatePath } from 'next/cache';

import { requireUserOrRedirect } from '@/lib/auth/session';
import { formString } from '@/lib/forms';
import {
  createPlaylist,
  deletePlaylist,
  duplicatePlaylist,
  importPlaylist,
  listPlaylists,
} from '@/lib/services/playlists';
import {
  getSpotifyStatus,
  importSpotifyItem,
  listImportable,
  syncSpotifyPlaylist,
} from '@/lib/services/spotify';
import { ConfirmDeleteButton, MoreMenu } from '@/components/dashboard/more-menu';
import { Command, EmptyState, PageHeader } from '@/components/dashboard/page-header';
import { PlaylistCover } from '@/components/dashboard/playlist-cover';
import { PendingSubmitButton } from '@/components/dashboard/pending-submit-button';
import { SpotifyActionForm } from '@/components/dashboard/spotify-action-form';
import {
  errorResult,
  importSuccessResult,
  syncSuccessResult,
  type ActionResult,
} from '@/lib/action-result';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { cn } from '@/lib/utils';

export const metadata: Metadata = { title: 'Playlists' };
export const dynamic = 'force-dynamic';

export default async function PlaylistsPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string; sort?: string }>;
}) {
  const user = await requireUserOrRedirect('/dashboard/playlists');
  const [allPlaylists, params, spotify] = await Promise.all([
    listPlaylists(user.id),
    searchParams,
    getSpotifyStatus(user.id),
  ]);

  // Search + sort are URL state, so results are shareable and back-button safe.
  const query = (params.q ?? '').trim().toLowerCase();
  const sort = params.sort ?? 'updated';
  const playlists = allPlaylists
    .filter(
      (playlist) =>
        query === '' ||
        playlist.name.toLowerCase().includes(query) ||
        (playlist.description?.toLowerCase().includes(query) ?? false) ||
        (playlist.folder?.toLowerCase().includes(query) ?? false),
    )
    .toSorted((a, b) =>
      sort === 'name'
        ? a.name.localeCompare(b.name)
        : sort === 'tracks'
          ? b.trackCount - a.trackCount
          : b.updatedAt.getTime() - a.updatedAt.getTime(),
    );

  const importable = spotify.linked ? await listImportable(user.id).catch(() => null) : null;

  // These two return a result instead of throwing: a thrown error inside a
  // plain form action never reaches the user. `useActionState` in
  // SpotifyActionForm renders the returned message. They stay inline, like every
  // other action on this page, and are passed down as props.
  async function importSpotify(_previous: ActionResult, formData: FormData): Promise<ActionResult> {
    'use server';
    const actor = await requireUserOrRedirect('/dashboard/playlists');
    try {
      const outcome = await importSpotifyItem(actor.id, formString(formData, 'spotifyId'));
      revalidatePath('/dashboard/playlists');
      return importSuccessResult(outcome);
    } catch (error) {
      return errorResult(error);
    }
  }

  async function syncSpotify(_previous: ActionResult, formData: FormData): Promise<ActionResult> {
    'use server';
    const actor = await requireUserOrRedirect('/dashboard/playlists');
    try {
      const outcome = await syncSpotifyPlaylist(actor.id, formString(formData, 'playlistId'));
      revalidatePath('/dashboard/playlists');
      return syncSuccessResult(outcome);
    } catch (error) {
      return errorResult(error);
    }
  }

  // Group by folder; unfiled playlists render first without a heading.
  const folders = [...new Set(playlists.map((playlist) => playlist.folder))]
    .sort((a, b) => (a === null ? -1 : b === null ? 1 : a.localeCompare(b)))
    .map((folder) => [folder, playlists.filter((playlist) => playlist.folder === folder)] as const);

  async function create(formData: FormData) {
    'use server';
    const actor = await requireUserOrRedirect('/dashboard/playlists');
    await createPlaylist(actor.id, {
      name: formString(formData, 'name'),
      description: formString(formData, 'description') || undefined,
      folder: formString(formData, 'folder').trim() || undefined,
    });
    revalidatePath('/dashboard/playlists');
  }

  async function duplicate(formData: FormData) {
    'use server';
    const actor = await requireUserOrRedirect('/dashboard/playlists');
    await duplicatePlaylist(actor.id, formString(formData, 'playlistId'));
    revalidatePath('/dashboard/playlists');
  }

  async function importFromFile(formData: FormData) {
    'use server';
    const actor = await requireUserOrRedirect('/dashboard/playlists');
    const file = formData.get('file');
    if (!(file instanceof File) || file.size === 0 || file.size > 5_000_000) return;
    // importPlaylist validates the document; malformed JSON becomes a
    // ValidationError through the same parse path as the API route.
    let document: unknown;
    try {
      document = JSON.parse(await file.text());
    } catch {
      return;
    }
    await importPlaylist(actor.id, document);
    revalidatePath('/dashboard/playlists');
  }

  async function remove(formData: FormData) {
    'use server';
    const actor = await requireUserOrRedirect('/dashboard/playlists');
    await deletePlaylist(actor.id, formString(formData, 'playlistId'));
    revalidatePath('/dashboard/playlists');
  }

  return (
    <div className="flex flex-col gap-7">
      <PageHeader
        title="Playlists"
        description={
          <>
            Save the songs you love and queue them in Discord with <Command>/playlist play</Command>
            .
          </>
        }
      />

      <details className="group">
        <summary className={cn(buttonVariants(), 'list-none [&::-webkit-details-marker]:hidden')}>
          <Plus aria-hidden className="transition-transform group-open:rotate-45" />
          New playlist
        </summary>
        <div className="bg-card mt-4 grid gap-8 rounded-xl p-6 lg:grid-cols-[1.6fr_1fr]">
          <form action={create} className="flex flex-col gap-4">
            <h2 className="text-lg font-semibold tracking-tight">Create a playlist</h2>
            <div className="grid gap-2">
              <Label htmlFor="name">Name</Label>
              <Input id="name" name="name" required maxLength={100} placeholder="Late night mix" />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="description">Description (optional)</Label>
              <Input id="description" name="description" maxLength={500} />
            </div>
            <div className="grid gap-2">
              <Label htmlFor="folder">Folder (optional)</Label>
              <Input id="folder" name="folder" maxLength={100} placeholder="e.g. Chill" />
            </div>
            <PendingSubmitButton pendingLabel="Creating…" className="self-start">
              Create
            </PendingSubmitButton>
          </form>
          <form action={importFromFile} className="flex flex-col gap-4">
            <h2 className="text-lg font-semibold tracking-tight">Import a file</h2>
            <div className="grid gap-2">
              <Label htmlFor="file">Playlist export (.json)</Label>
              <Input id="file" name="file" type="file" accept="application/json,.json" required />
            </div>
            <PendingSubmitButton
              variant="secondary"
              pendingLabel="Importing…"
              className="self-start"
            >
              Import
            </PendingSubmitButton>
          </form>
        </div>
      </details>

      {allPlaylists.length > 0 && (
        <form method="get" className="flex flex-wrap items-center gap-2">
          <Input
            type="search"
            name="q"
            defaultValue={params.q ?? ''}
            placeholder="Search playlists"
            className="sm:max-w-72"
            aria-label="Search playlists"
          />
          <select
            name="sort"
            defaultValue={sort}
            aria-label="Sort playlists"
            className="border-input bg-popover h-11 flex-1 rounded-lg border px-3 text-sm sm:flex-none"
          >
            <option value="updated">Recently updated</option>
            <option value="name">Name</option>
            <option value="tracks">Track count</option>
          </select>
          <Button type="submit" variant="secondary" className="md:h-11">
            Apply
          </Button>
        </form>
      )}

      {playlists.length === 0 ? (
        query === '' ? (
          <EmptyState icon={ListMusic} title="No playlists yet">
            Create your first one with New playlist, or import one from Spotify.
          </EmptyState>
        ) : (
          <EmptyState icon={Search} title="No playlists match">
            Nothing matches your search. Try a different word.
          </EmptyState>
        )
      ) : (
        folders.map(([folder, group]) => (
          <section key={folder ?? '(none)'} className="flex flex-col gap-4">
            {folder !== null && (
              <h2 className="flex items-center gap-2.5 text-lg font-semibold tracking-tight">
                <FolderOpen aria-hidden className="text-muted-foreground size-5" /> {folder}
              </h2>
            )}
            <ul className="grid grid-cols-2 gap-x-3 gap-y-6 sm:grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] sm:gap-x-5">
              {group.map((playlist) => (
                <li key={playlist.id} className="flex min-w-0 flex-col gap-2.5">
                  <AppLink
                    href={`/dashboard/playlists/${playlist.id}`}
                    aria-label={`Open ${playlist.name}`}
                    className="transition-opacity hover:opacity-85"
                  >
                    <PlaylistCover tracks={playlist.tracks} />
                  </AppLink>
                  <div className="flex items-start gap-1">
                    <div className="min-w-0 flex-1">
                      <h3 className="truncate font-semibold">
                        <AppLink
                          href={`/dashboard/playlists/${playlist.id}`}
                          className="underline-offset-4 hover:underline"
                        >
                          {playlist.name}
                        </AppLink>
                      </h3>
                      <p className="text-muted-foreground truncate text-sm">
                        {String(playlist.trackCount)} track{playlist.trackCount === 1 ? '' : 's'},{' '}
                        {playlist.visibility.toLowerCase()}
                      </p>
                    </div>
                    <MoreMenu label={`More actions for ${playlist.name}`}>
                      <Button asChild size="sm" variant="ghost">
                        <a href={`/api/playlist/${playlist.id}/export`} download>
                          <Download aria-hidden /> Export
                        </a>
                      </Button>
                      <form action={duplicate}>
                        <input type="hidden" name="playlistId" value={playlist.id} />
                        <PendingSubmitButton size="sm" variant="ghost" pendingLabel="Duplicating…">
                          <Copy aria-hidden /> Duplicate
                        </PendingSubmitButton>
                      </form>
                      {playlist.spotifyId !== null && (
                        <SpotifyActionForm
                          action={syncSpotify}
                          fieldName="playlistId"
                          fieldValue={playlist.id}
                          variant="ghost"
                          label={
                            <>
                              <RefreshCw aria-hidden /> Sync
                            </>
                          }
                          pendingLabel="Syncing…"
                          title="Re-sync from Spotify"
                        />
                      )}
                      <form action={remove}>
                        <input type="hidden" name="playlistId" value={playlist.id} />
                        <ConfirmDeleteButton />
                      </form>
                    </MoreMenu>
                  </div>
                  {playlist.description !== null && (
                    <p className="text-muted-foreground line-clamp-2 text-sm">
                      {playlist.description}
                    </p>
                  )}
                </li>
              ))}
            </ul>
          </section>
        ))
      )}

      {importable !== null && (
        <section className="flex flex-col gap-4">
          <div>
            <h2 className="text-lg font-semibold tracking-tight">Import from Spotify</h2>
            <p className="text-muted-foreground mt-1 max-w-[66ch]">
              Linked as {spotify.displayName ?? 'your Spotify account'}. Imports land in the Spotify
              folder and can be re-synced any time.
            </p>
          </div>
          <ul className="grid grid-cols-1 gap-x-10 gap-y-3 lg:grid-cols-2">
            {importable.slice(0, 30).map((item) => (
              <li key={item.spotifyId} className="flex items-center gap-4">
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{item.name}</span>
                  <span className="text-muted-foreground block truncate text-sm">
                    {item.owner ?? 'Library'}
                    {item.trackCount > 0 ? `, ${String(item.trackCount)} tracks` : ''}
                  </span>
                  {item.importBlocked && (
                    <span className="text-muted-foreground block text-sm">
                      Spotify only allows importing playlists you own or collaborate on
                    </span>
                  )}
                </span>
                <SpotifyActionForm
                  action={importSpotify}
                  fieldName="spotifyId"
                  fieldValue={item.spotifyId}
                  label={item.importedPlaylistId === null ? 'Import' : 'Re-sync'}
                  pendingLabel={item.importedPlaylistId === null ? 'Importing…' : 'Syncing…'}
                />
              </li>
            ))}
          </ul>
        </section>
      )}
    </div>
  );
}
