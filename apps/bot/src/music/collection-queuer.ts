/**
 * Adds a playlist or album to a room's queue, possibly in several steps.
 *
 * Shared by `/playlist play`, `/spotify playlists` and playlist links in
 * `/play`, so all three skip songs that are already queued, take what fits
 * when the queue is nearly full, and can name what was left out.
 */
import type { GuildPlayer } from './guild-player.js';
import { LEFT_OUT, type LeftOutSong } from './left-out.js';
import { queuedKeys, withoutQueued } from './queue-dedupe.js';
import type { QueuedTrack } from './track.js';

type Room = Pick<GuildPlayer, 'enqueue' | 'isPlaying'> & {
  readonly queue: Pick<
    GuildPlayer['queue'],
    'capacity' | 'current' | 'loopMode' | 'size' | 'tracks' | 'upcoming'
  >;
};

export class CollectionQueuer {
  readonly #room: Room;
  /** Songs that count as already queued; grows with every song added. */
  readonly #present: Set<string>;

  /** Songs added so far. */
  queued = 0;
  /** Songs skipped because they were already in the queue. */
  duplicates = 0;
  readonly leftOut: LeftOutSong[] = [];

  constructor(room: Room) {
    this.#room = room;
    const { queue } = room;
    // A song that has finished playing is not waiting any more, so replaying a
    // finished playlist works. Under a queue loop it does come round again.
    this.#present = queuedKeys(
      queue.loopMode === 'queue'
        ? queue.tracks
        : [...(queue.current === null ? [] : [queue.current]), ...queue.upcoming],
    );
  }

  /** `position` is the queue index of the first song added. */
  async add(
    tracks: readonly QueuedTrack[],
    options: { readonly next?: boolean } = {},
  ): Promise<{
    readonly added: number;
    readonly position: number;
    readonly startedPlayback: boolean;
  }> {
    const { keep, skipped } = withoutQueued(
      tracks.map((track) => ({
        title: track.title,
        artist: track.author,
        uri: track.uri,
        track,
      })),
      this.#present,
    );
    this.duplicates += skipped;

    const space = Math.max(this.#room.queue.capacity - this.#room.queue.size, 0);
    const songs = keep.slice(0, space).map((entry) => entry.track);
    this.leftOut.push(
      ...keep
        .slice(space)
        .map(({ title, artist }) => ({ title, artist, reason: LEFT_OUT.queueFull })),
    );

    // Nothing new, but the room is silent with these songs waiting in it (a
    // restored queue, say): an empty enqueue starts what is there.
    if (songs.length === 0 && this.#room.isPlaying) {
      return { added: 0, position: this.#room.queue.size, startedPlayback: false };
    }
    const { position, startedPlayback } = await this.#room.enqueue(songs, options);
    this.queued += songs.length;
    return { added: songs.length, position, startedPlayback };
  }

  /** A sentence for the reply about the skipped songs; empty when there are none. */
  get duplicateNote(): string {
    return this.duplicates === 0
      ? ''
      : ` ${String(this.duplicates)} skipped: already in the queue.`;
  }
}
