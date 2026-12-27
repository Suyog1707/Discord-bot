import type { Metadata } from 'next';
import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';

import { NewPlaylist } from '@/components/dashboard/new-playlist';
import { Command, PageHeader } from '@/components/dashboard/page-header';
import { PlaylistLibrary } from '@/components/dashboard/playlist-library';
import { SpotifyImports } from '@/components/dashboard/spotify-imports';
import {
  errorResult,
  importSuccessResult,
  syncSuccessResult,
  type ActionResult,
} from '@/lib/action-result';
import { requireUserOrRedirect } from '@/lib/auth/session';
import { data } from '@/lib/data';
import { formString } from '@/lib/forms';
import { loadPage } from '@/lib/load-page';
import { parseLibraryQuery } from '@/lib/playlist-library';

export const metadata: Metadata = { title: 'Playlists' };
export const dynamic = 'force-dynamic';
/** Its Spotify sync answers within 55 seconds; Vercel would stop it sooner. */
export const maxDuration = 60;

const PATH = '/dashboard/playlists';
/** Next refuses a larger form before the action runs. */
const MAX_FILE_BYTES = 1_024_000;

const failed = (message: string): ActionResult => ({ status: 'error', message });
const done = (message: string): ActionResult => ({ status: 'success', message });

/** Run a change for the signed-in user; a failure comes back as a message. */
async function change(run: () => Promise<ActionResult>): Promise<ActionResult> {
  try {
    await requireUserOrRedirect(PATH);
    const result = await run();
    // The whole dashboard, so no cached page still shows the old playlists.
    if (result.status === 'success') revalidatePath('/dashboard', 'layout');
    return result;
  } catch (error) {
    unstable_rethrow(error);
    return errorResult(error);
  }
}

async function create(formData: FormData) {
  'use server';
  return change(async () => {
    const name = formString(formData, 'name').trim();
    await data('createPlaylist', {
      name,
      description: formString(formData, 'description').trim() || undefined,
      folder: formString(formData, 'folder').trim() || undefined,
    });
    return done(`Created “${name}”.`);
  });
}

async function importFromFile(formData: FormData) {
  'use server';
  return change(async () => {
    const file = formData.get('file');
    if (!(file instanceof File) || file.size === 0) return failed('Choose a .json file first.');
    if (file.size > MAX_FILE_BYTES) return failed('That file is too large. The limit is 1000 KB.');
    let document: unknown;
    try {
      document = JSON.parse(await file.text());
    } catch {
      return failed('That file is not valid JSON.');
    }
    await data('importPlaylist', document);
    return done('Playlist imported.');
  });
}

async function duplicate(playlistId: string) {
  'use server';
  return change(async () => {
    await data('duplicatePlaylist', playlistId);
    return done('Playlist duplicated.');
  });
}

async function remove(playlistId: string) {
  'use server';
  return change(async () => {
    await data('deletePlaylist', playlistId);
    return done('Playlist deleted.');
  });
}

async function importSpotify(spotifyId: string) {
  'use server';
  return change(async () => importSuccessResult(await data('importSpotifyItem', spotifyId)));
}

async function resync(playlistId: string) {
  'use server';
  return change(async () => syncSuccessResult(await data('syncSpotifyPlaylist', playlistId)));
}

export default async function PlaylistsPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string | string[]; sort?: string | string[] }>;
}) {
  const query = parseLibraryQuery(await searchParams);
  const { playlists, spotify } = await loadPage(PATH, () => data('getPlaylistsPage'));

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
      >
        <NewPlaylist create={create} importFile={importFromFile} />
      </PageHeader>
      <PlaylistLibrary
        playlists={playlists}
        initialQuery={query}
        duplicate={duplicate}
        remove={remove}
        resync={resync}
      />
      <SpotifyImports spotify={spotify} action={importSpotify} />
    </div>
  );
}
