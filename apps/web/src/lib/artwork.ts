/**
 * Cover art for a track that was stored without one.
 *
 * Play history keeps the link but not the artwork. A YouTube link already
 * contains everything its thumbnail address needs, so those covers can be
 * derived instead of stored.
 */
const YOUTUBE_ID = /(?:youtu\.be\/|[?&]v=|\/shorts\/|\/embed\/)([\w-]{11})(?:[?&#/]|$)/u;

export function artworkFor(track: {
  readonly artworkUrl?: string | null;
  readonly uri: string | null;
}): string | null {
  if (track.artworkUrl != null && track.artworkUrl !== '') return track.artworkUrl;
  if (track.uri === null || !/^https?:\/\/(?:[\w-]+\.)*youtu(?:be\.com|\.be)\//u.test(track.uri)) {
    return null;
  }
  const id = YOUTUBE_ID.exec(track.uri)?.[1];
  return id === undefined ? null : `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;
}
