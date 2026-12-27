import { isAppError } from '@discord-music/shared';
import type { Metadata } from 'next';
import { revalidatePath } from 'next/cache';
import { notFound, unstable_rethrow } from 'next/navigation';
import { cache } from 'react';

import { PlaylistCover } from '@/components/dashboard/playlist-cover';
import { PlaylistSongs } from '@/components/dashboard/playlist-songs';
import { PlaylistTitle } from '@/components/dashboard/playlist-title';
import { ResyncButton } from '@/components/dashboard/resync-button';
import { AppLink } from '@/components/navigation/app-link';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { errorResult, syncSuccessResult, type ActionResult } from '@/lib/action-result';
import { requireUserOrRedirect } from '@/lib/auth/session';
import { data } from '@/lib/data';
import { loadPage } from '@/lib/load-page';
import { parsePlaylistQuery, type PlaylistSort } from '@/lib/playlist-sort';
import { formatDuration } from '@/lib/utils';

export const dynamic = 'force-dynamic';
/** Its Spotify sync answers within 55 seconds; Vercel would stop it sooner. */
export const maxDuration = 60;

interface Props {
  params: Promise<{ playlistId: string }>;
  searchParams: Promise<{ q?: string | string[]; sort?: string | string[] }>;
}

/** Asked for once per request, though the title and the page both need it. */
const getPage = cache((playlistId: string, q: string, sort: PlaylistSort) =>
  loadPage(`/dashboard/playlists/${playlistId}`, () =>
    data('getPlaylistPage', playlistId, { q, sort }),
  ),
);

export async function generateMetadata({ params, searchParams }: Props): Promise<Metadata> {
  const { playlistId } = await params;
  const { q, sort } = parsePlaylistQuery(await searchParams);
  try {
    return { title: (await getPage(playlistId, q, sort)).playlist.name };
  } catch {
    // The page answers for it: a 404, a redirect to sign in, or an error.
    return { title: 'Playlist' };
  }
}

/** Run a change for the signed-in user; a failure comes back as a message. */
async function change<T extends object>(path: string, run: () => Promise<T>) {
  try {
    await requireUserOrRedirect(path);
    const result = await run();
    // The whole dashboard, so no cached page still shows the old playlist.
    revalidatePath('/dashboard', 'layout');
    return { status: 'done' as const, ...result };
  } catch (error) {
    unstable_rethrow(error);
    const result = errorResult(error);
    return { status: 'error' as const, message: result.status === 'error' ? result.message : '' };
  }
}

export default async function PlaylistDetailPage({ params, searchParams }: Props) {
  const { playlistId } = await params;
  const path = `/dashboard/playlists/${playlistId}`;
  const query = parsePlaylistQuery(await searchParams);

  let page;
  try {
    page = await getPage(playlistId, query.q, query.sort);
  } catch (error) {
    if (isAppError(error) && error.statusCode === 404) notFound();
    throw error;
  }
  const { playlist, tracks } = page;

  async function rename(name: string): Promise<ActionResult> {
    'use server';
    const outcome = await change(path, async () => {
      await data('updatePlaylist', playlistId, { name });
      return {};
    });
    return outcome.status === 'error'
      ? outcome
      : { status: 'success', message: 'Playlist renamed.' };
  }

  async function takeOut(trackId: string) {
    'use server';
    return change(path, async () => ({
      undoToken: (await data('takeOutPlaylistTrack', playlistId, trackId)).undoToken,
    }));
  }

  async function restore(undoToken: string) {
    'use server';
    return change(path, async () => {
      await data('restorePlaylistTrack', undoToken);
      return {};
    });
  }

  async function resync(id: string): Promise<ActionResult> {
    'use server';
    const outcome = await change(path, async () => ({
      result: syncSuccessResult(await data('syncSpotifyPlaylist', id)),
    }));
    return outcome.status === 'error' ? outcome : outcome.result;
  }

  return (
    <div className="flex flex-col gap-8">
      <header className="grid grid-cols-[6.5rem_minmax(0,1fr)] items-end gap-5 md:grid-cols-[13rem_minmax(0,1fr)] md:gap-8">
        <PlaylistCover tracks={playlist.covers} className="shadow-2xl shadow-black/20" />
        <div className="flex min-w-0 flex-col items-start gap-3">
          <PlaylistTitle name={playlist.name} rename={rename} />
          <p className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
            {String(playlist.trackCount)} song{playlist.trackCount === 1 ? '' : 's'},{' '}
            {formatDuration(playlist.totalMs)}
            <Badge variant="outline">{playlist.visibility.toLowerCase()}</Badge>
          </p>
          <Button variant="outline" size="sm" asChild>
            <AppLink href="/dashboard/playlists">All playlists</AppLink>
          </Button>
        </div>
      </header>

      {playlist.spotifyId !== null && (
        <div className="flex flex-col items-start gap-2">
          {playlist.sync !== null && (
            <ResyncButton
              playlistId={playlist.id}
              name={playlist.name}
              sync={playlist.sync}
              action={resync}
            />
          )}
          <p className="text-muted-foreground max-w-[66ch] text-sm">
            Songs you remove come back on the next re-sync if they are still on Spotify.
          </p>
        </div>
      )}

      <PlaylistSongs
        playlistId={playlist.id}
        fromSpotify={playlist.spotifyId !== null}
        syncedAt={playlist.sync?.lastSyncedAt ?? null}
        initial={tracks}
        initialQuery={query}
        takeOut={takeOut}
        restore={restore}
      />
    </div>
  );
}
