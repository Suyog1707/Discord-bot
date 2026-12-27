import { isAppError } from '@discord-music/shared';
import { ListMusic } from 'lucide-react';
import type { Metadata } from 'next';
import { AppLink } from '@/components/navigation/app-link';
import { notFound } from 'next/navigation';
import { revalidatePath } from 'next/cache';

import { requireUserOrRedirect } from '@/lib/auth/session';
import { data } from '@/lib/data';
import { formString } from '@/lib/forms';
import { formatDuration } from '@/lib/utils';
import { Command, EmptyState } from '@/components/dashboard/page-header';
import { PendingSubmitButton } from '@/components/dashboard/pending-submit-button';
import { PlaylistCover } from '@/components/dashboard/playlist-cover';
import { RemoveButton } from '@/components/dashboard/remove-button';
import { TrackRow } from '@/components/dashboard/track-row';
import { artworkFor } from '@/lib/artwork';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';

export const metadata: Metadata = { title: 'Playlist' };
export const dynamic = 'force-dynamic';
/** Its Spotify sync answers within 55 seconds; Vercel would stop it sooner. */
export const maxDuration = 60;

export default async function PlaylistDetailPage({
  params,
}: {
  params: Promise<{ playlistId: string }>;
}) {
  const { playlistId } = await params;
  await requireUserOrRedirect(`/dashboard/playlists/${playlistId}`);

  let playlist;

  try {
    playlist = await data('getPlaylist', playlistId);
  } catch (error) {
    if (isAppError(error) && error.statusCode === 404) notFound();
    throw error;
  }

  const totalMs = playlist.tracks.reduce((total, track) => total + track.durationMs, 0);

  async function rename(formData: FormData) {
    'use server';
    await requireUserOrRedirect(`/dashboard/playlists/${playlistId}`);
    await data('updatePlaylist', playlistId, { name: formString(formData, 'name') });
    revalidatePath(`/dashboard/playlists/${playlistId}`);
  }

  async function removeTrack(formData: FormData) {
    'use server';
    await requireUserOrRedirect(`/dashboard/playlists/${playlistId}`);
    await data('removeTrackFromPlaylist', playlistId, formString(formData, 'trackId'));
    revalidatePath(`/dashboard/playlists/${playlistId}`);
  }

  return (
    <div className="flex flex-col gap-8">
      <header className="grid grid-cols-[6.5rem_minmax(0,1fr)] items-end gap-5 md:grid-cols-[13rem_minmax(0,1fr)] md:gap-8">
        <PlaylistCover tracks={playlist.tracks} className="shadow-2xl shadow-black/20" />
        <div className="flex min-w-0 flex-col items-start gap-3">
          <h1 className="line-clamp-3 max-w-full break-words text-2xl font-semibold leading-tight tracking-tight md:text-5xl">
            {playlist.name}
          </h1>
          <p className="text-muted-foreground flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
            {String(playlist.trackCount)} track{playlist.trackCount === 1 ? '' : 's'},{' '}
            {formatDuration(totalMs)}
            <Badge variant="outline">{playlist.visibility.toLowerCase()}</Badge>
          </p>
          <Button variant="outline" size="sm" asChild>
            <AppLink href="/dashboard/playlists">All playlists</AppLink>
          </Button>
        </div>
      </header>

      <form action={rename} className="flex max-w-lg items-end gap-3">
        <div className="grid min-w-0 flex-1 gap-2">
          <Label htmlFor="name">Playlist name</Label>
          <Input id="name" name="name" defaultValue={playlist.name} required maxLength={100} />
        </div>
        <PendingSubmitButton variant="secondary" pendingLabel="Saving…" className="md:h-11">
          Rename
        </PendingSubmitButton>
      </form>

      {playlist.tracks.length === 0 ? (
        <EmptyState icon={ListMusic} title="No tracks yet">
          While a song is playing in Discord, add it here with <Command>/playlist add</Command>.
        </EmptyState>
      ) : (
        <ol className="-mx-2">
          {playlist.tracks.map((track) => (
            <TrackRow
              key={track.id}
              lead={track.position + 1}
              title={track.title}
              author={track.author}
              uri={track.uri}
              cover={artworkFor(track)}
              meta={formatDuration(track.durationMs)}
              action={
                <form action={removeTrack}>
                  <input type="hidden" name="trackId" value={track.id} />
                  <RemoveButton title={track.title} />
                </form>
              }
            />
          ))}
        </ol>
      )}
    </div>
  );
}
