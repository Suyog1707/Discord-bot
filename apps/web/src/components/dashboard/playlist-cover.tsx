import { Cover } from '@/components/cover';
import { artworkFor } from '@/lib/artwork';
import { cn } from '@/lib/utils';

/** A playlist's picture: its first four covers, or one when there are fewer. */
export function PlaylistCover({
  tracks,
  className,
}: {
  tracks: readonly { readonly artworkUrl: string | null; readonly uri: string | null }[];
  className?: string;
}) {
  const covers = tracks.map(artworkFor).filter((url) => url !== null);
  if (covers.length < 4) {
    return <Cover url={covers[0] ?? null} className={cn('h-auto w-full rounded-lg', className)} />;
  }
  return (
    <span className={cn('grid grid-cols-2 overflow-hidden rounded-lg', className)}>
      {covers.slice(0, 4).map((url, index) => (
        <Cover key={index} url={url} className="h-auto w-full rounded-none" />
      ))}
    </span>
  );
}
