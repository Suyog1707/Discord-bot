/**
 * Where the time goes between pressing Enter on `/play` and hearing it.
 *
 * Every mark is an offset from the moment Discord created the interaction,
 * read out of its snowflake — so the Discord → router leg, the router's own
 * work and the queue hop are all inside the numbers, rather than invisible
 * before the first one. "It feels slow" becomes a line that says which part.
 *
 * A mark that did not happen is left out rather than reported as zero: a
 * gateway command has no router, a bot already in the channel does not join,
 * and a song queued behind another does not start.
 *
 * Fields:
 * - `trackStartMs` (also emitted as `audioMs`, kept so existing log queries
 *   still work): Lavalink's TrackStartEvent. The track was handed to the
 *   player; it is NOT audible yet, because the stream is resolved afterwards.
 * - `firstAudioMs`: the estimated moment audio frames actually started
 *   flowing to Discord (Lavalink's position advancing on a connected voice
 *   connection, polled about every 100 ms; accuracy is roughly one poll
 *   interval plus REST latency). Omitted if not seen within the bound, or if
 *   the track ended or the player was destroyed first.
 *
 * PLAY_TIMELINE is logged ONCE per /play: immediately if this /play did not
 * start playback, otherwise after both the TrackStart wait and the first-audio
 * measurement settle (each bounded by 15 s). A slow start delays the log line,
 * never the reply.
 */
import { SnowflakeUtil } from 'discord.js';

export interface PlayMarks {
  readonly interactionId: string;
  /** The router queued it. */
  readonly routedAt?: number | undefined;
  /** This container took it off the queue. */
  readonly pickedUpAt?: number | undefined;
  /** The command started running, after the guards. */
  readonly executeAt: number;
  /** The voice join was about to be sent — everything before this is setup. */
  readonly joinStartedAt?: number | undefined;
  /** Voice connected, or the room turned out to be held already. */
  readonly joinedAt?: number | undefined;
  /** The query became tracks. */
  readonly resolvedAt?: number | undefined;
  /** Lavalink was asked to play. */
  readonly playRequestedAt?: number | undefined;
  /** Lavalink's TrackStartEvent: the track was handed to the player, not yet audible. */
  readonly trackStartAt?: number | undefined;
  /** Estimated moment audio frames started flowing to Discord. */
  readonly firstAudioAt?: number | undefined;
}

export interface PlayTimeline {
  readonly routedMs?: number;
  readonly pickedUpMs?: number;
  readonly executeMs: number;
  readonly joinStartedMs?: number;
  readonly joinedMs?: number;
  readonly resolvedMs?: number;
  readonly playRequestedMs?: number;
  readonly trackStartMs?: number;
  /** Same value as `trackStartMs`; kept for existing log queries. */
  readonly audioMs?: number;
  readonly firstAudioMs?: number;
}

export function playTimeline(marks: PlayMarks): PlayTimeline {
  const pressedAt = SnowflakeUtil.timestampFrom(marks.interactionId);
  const since = (at: number | undefined): number | undefined =>
    at === undefined ? undefined : at - pressedAt;

  const offsets = {
    routedMs: since(marks.routedAt),
    pickedUpMs: since(marks.pickedUpAt),
    joinStartedMs: since(marks.joinStartedAt),
    joinedMs: since(marks.joinedAt),
    resolvedMs: since(marks.resolvedAt),
    playRequestedMs: since(marks.playRequestedAt),
    trackStartMs: since(marks.trackStartAt),
    audioMs: since(marks.trackStartAt),
    firstAudioMs: since(marks.firstAudioAt),
  };

  return {
    executeMs: marks.executeAt - pressedAt,
    ...Object.fromEntries(Object.entries(offsets).filter(([, value]) => value !== undefined)),
  };
}
