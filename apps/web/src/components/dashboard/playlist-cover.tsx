import { Cover } from '@/components/cover';
import { mosaicSource } from '@/components/cover-sources';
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
  const covers = tracks
    .flatMap((track) => {
      const url = artworkFor(track);
      return url === null ? [] : [{ url, uri: track.uri }];
    })
    .slice(0, 4);
  const square = cn('h-auto w-full rounded-lg', className);
  if (covers.length < 4) {
    return <Cover url={covers[0]?.url ?? null} uri={covers[0]?.uri} className={square} />;
  }
  const grid = (
    <span className={cn('grid grid-cols-2 overflow-hidden rounded-lg', className)}>
      {covers.map(({ url, uri }, index) => (
        <Cover key={index} url={url} uri={uri} className="h-auto w-full rounded-none" />
      ))}
    </span>
  );
  // One light picture for four Spotify covers, and the four if it fails.
  const mosaic = mosaicSource(covers.map((cover) => cover.url));
  return mosaic === null ? grid : <Cover url={mosaic} className={square} fallback={grid} />;
}
