'use client';

import { Copy, Download, Trash2 } from 'lucide-react';

import { ResyncButton, useToastedAction } from './resync-button';

import { PlaylistCover } from '@/components/dashboard/playlist-cover';
import { AppLink } from '@/components/navigation/app-link';
import { DropdownMenuItem, MoreMenu } from '@/components/ui/dropdown-menu';
import type { ActionResult } from '@/lib/action-result';
import type { PlaylistCard as Playlist } from '@/lib/services/playlists';

export function PlaylistCard({
  playlist,
  duplicate,
  resync,
  onDelete,
}: {
  playlist: Playlist;
  duplicate: (playlistId: string) => Promise<ActionResult>;
  resync: (playlistId: string) => Promise<ActionResult>;
  onDelete: () => void;
}) {
  const { id, name, description, sync, trackCount } = playlist;
  const href = `/dashboard/playlists/${id}`;
  const [, runDuplicate] = useToastedAction(() => duplicate(id));

  return (
    <li data-playlist={id} className="flex min-w-0 flex-col gap-2.5">
      {/* The name below is the same link, so this one is for pointers only. */}
      <AppLink
        href={href}
        aria-hidden
        tabIndex={-1}
        className="transition-opacity hover:opacity-85"
      >
        <PlaylistCover tracks={playlist.tracks} />
      </AppLink>
      <div className="flex items-start gap-1">
        <div className="min-w-0 flex-1">
          <h3 className="font-semibold">
            <AppLink
              href={href}
              data-name
              className="flex min-h-11 items-center underline-offset-4 hover:underline"
            >
              <span className="truncate">{name}</span>
            </AppLink>
          </h3>
          <p className="text-muted-foreground text-sm">
            {String(trackCount)} {trackCount === 1 ? 'song' : 'songs'},{' '}
            {playlist.visibility.toLowerCase()}
          </p>
        </div>
        <MoreMenu label={`More actions for ${name}`}>
          <DropdownMenuItem asChild>
            <a href={`/api/playlist/${id}/export`} download>
              <Download aria-hidden /> Export
            </a>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={runDuplicate}>
            <Copy aria-hidden /> Duplicate
          </DropdownMenuItem>
          <DropdownMenuItem variant="destructive" onSelect={onDelete}>
            <Trash2 aria-hidden /> Delete
          </DropdownMenuItem>
        </MoreMenu>
      </div>
      {description !== null && description !== '' && (
        <p className="text-muted-foreground line-clamp-2 break-words text-sm">{description}</p>
      )}
      {sync !== null && <ResyncButton playlistId={id} name={name} sync={sync} action={resync} />}
    </li>
  );
}
