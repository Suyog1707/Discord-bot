import { artworkFor } from '@/lib/artwork';

/** About 64px for rows, about 300px for large covers. */
export type CoverSize = 'small' | 'medium';

// Spotify names the size in the first part of the image id: 640, 300 or 64px.
const SPOTIFY_ART =
  /^(https:\/\/i\.scdn\.co\/image\/ab67616d)(?:0000b273|00001e02|00004851)([\da-f]+)$/u;
const SPOTIFY_CODE: Record<CoverSize, string> = { small: '00004851', medium: '00001e02' };

const YOUTUBE_ART = /^https:\/\/i\.ytimg\.com\/vi\/([\w-]{11})\/[^/?#]+\.jpg(?:\?.*)?$/u;

/** The address of a picture near the size it is shown at; unknown ones are kept. */
export function coverSource(url: string, size: CoverSize): string {
  if (SPOTIFY_ART.test(url)) return url.replace(SPOTIFY_ART, `$1${SPOTIFY_CODE[size]}$2`);
  // For both sizes: the smaller default.jpg has black bars.
  const id = YOUTUBE_ART.exec(url)?.[1];
  return id === undefined ? url : `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
}

/**
 * The one picture Spotify makes of four album covers, far lighter than four.
 * The address is undocumented, so callers need the four covers as a fallback.
 */
export function mosaicSource(urls: readonly string[]): string | null {
  const ids: string[] = [];
  for (const url of urls.slice(0, 4)) {
    const hash = SPOTIFY_ART.exec(url)?.[2];
    if (hash?.length !== 24) return null;
    ids.push(`ab67616d${SPOTIFY_CODE.medium}${hash}`);
  }
  return ids.length === 4 ? `https://mosaic.scdn.co/300/${ids.join('')}` : null;
}

/** What to try, in order. Empty means there is nothing to show. */
export function coverSources({
  url,
  uri,
  size,
}: {
  url: string | null;
  uri?: string | null | undefined;
  size: CoverSize;
}): readonly string[] {
  const own = url === null || url === '' ? [] : [coverSource(url, size), url];
  const thumbnail = artworkFor({ uri: uri ?? null });
  return [...new Set(thumbnail === null ? own : [...own, thumbnail])];
}
