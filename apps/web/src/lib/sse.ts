/**
 * Helpers for the player SSE stream.
 *
 * Kept out of the route handler so the interesting decision — what a
 * late-joining client is allowed to be handed as its opening state — is a pure
 * function with tests, rather than logic buried inside a `ReadableStream`.
 */
import { decodePlayerEvent, type PlayerEvent } from '@discord-music/shared';

/**
 * Turn the snapshot retained in Redis into the first event of a stream.
 *
 * Returns `null` when there is nothing to send: no retained value, a malformed
 * one, or one belonging to a different guild. That last check is defence in
 * depth — the bot writes this value under a per-guild key, so a mismatch
 * should be impossible — but the stream is an authorization boundary, and it
 * must never relay another guild's player state even if keys were ever
 * mishandled upstream.
 *
 * On `null` the dashboard simply keeps whatever the page render gave it.
 *
 * The bot saves a snapshot only when something happens, so by now a playing
 * song is further along than its saved position. Clients count on from the
 * moment an event arrives; without the time since `sentAt` added here, the
 * progress bar would jump back whenever a stream reconnects.
 */
export function initialPlayerEvent(
  raw: string | null,
  guildId: string,
  voiceChannelId: string,
  now: number = Date.now(),
): PlayerEvent | null {
  if (raw === null) return null;

  const event = decodePlayerEvent(raw);
  if (event === null) return null;

  // Both must match. The key already encodes the room, so a mismatch means
  // something is badly wrong; checking anyway keeps one room's state from
  // ever reaching another room's stream.
  if (event.guildId !== guildId || event.voiceChannelId !== voiceChannelId) return null;

  const { state } = event;
  if (state?.current == null || state.paused || state.current.isStream) return event;
  const positionMs = Math.min(
    state.positionMs + Math.max(now - event.sentAt, 0),
    Math.max(state.current.durationMs, state.positionMs),
  );
  return { ...event, sentAt: now, state: { ...state, positionMs } };
}
