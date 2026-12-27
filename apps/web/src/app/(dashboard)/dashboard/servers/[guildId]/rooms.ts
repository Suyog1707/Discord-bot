/** Turns the saved rooms of a server into what the room grid and player start from. */
import { identityOf, type PlayerSnapshot } from '@discord-music/shared';

import type { RoomTab } from '@/components/dashboard/server-rooms';
import type { ServerDetail, ServerRoom } from '@/lib/services/guilds';

const MAX_UPCOMING = 100;

const toSnapshotTrack = (track: ServerRoom['tracks'][number]) => ({
  // The persisted view has no identifier/source; position + URI are enough
  // to seed the display until the first live snapshot replaces everything.
  identifier: `persisted-${String(track.position)}`,
  title: track.title,
  author: track.author,
  durationMs: track.durationMs,
  uri: track.uri,
  artworkUrl: track.artworkUrl,
  isStream: track.isStream,
  // Not saved, so left empty; the player shows neither until it is known.
  source: '',
  requestedByName: '',
  // The canonical key the bot itself would use, so a dislike pressed
  // before the first live snapshot arrives names the same song.
  trackKey: track.sourceKey ?? identityOf(track.author, track.title).key,
});

/**
 * One seed per room. Last persisted state seeds each live view; that room's
 * stream takes over from its first event. Position is unknown between
 * persists, so it starts at 0.
 */
function seedFor(room: ServerRoom, settings: ServerDetail['settings']): PlayerSnapshot | null {
  const current = room.tracks.find((track) => track.position === room.currentIndex);
  if (current === undefined || !room.live) return null;
  return {
    current: toSnapshotTrack(current),
    positionMs: 0,
    paused: room.paused,
    volume: room.volume,
    loopMode: room.loopMode.toLowerCase() as 'off' | 'track' | 'queue',
    autoplayEnabled: settings.autoplayEnabled,
    stayConnected: settings.stayConnected,
    activeFilter: null,
    voiceChannelId: room.voiceChannelId,
    upcoming: room.tracks
      .filter((track) => track.position > room.currentIndex)
      .slice(0, MAX_UPCOMING)
      .map(toSnapshotTrack),
    // The tracks sent are capped; the count is not.
    upcomingTotal: Math.max(room.trackCount - room.currentIndex - 1, 0),
  };
}

const rank = ({ initial }: RoomTab) => (initial === null ? 2 : initial.paused ? 1 : 0);

/** Playing rooms first, then paused, then quiet, each by name. */
export function roomTabs(
  rooms: readonly ServerRoom[],
  settings: ServerDetail['settings'],
): RoomTab[] {
  return rooms
    .map((room) => ({
      voiceChannelId: room.voiceChannelId,
      name: room.name,
      initial: seedFor(room, settings),
      saved: room.tracks
        .filter((track) => track.position >= room.currentIndex)
        .slice(0, MAX_UPCOMING)
        .map(toSnapshotTrack),
    }))
    .sort(
      (a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name, undefined, { numeric: true }),
    );
}
