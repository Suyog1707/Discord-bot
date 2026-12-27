/**
 * Result shape and message helpers for server actions that report back to the
 * user through `useActionState` instead of throwing.
 *
 * A thrown error inside a plain `<form action>` never reaches the UI, so the
 * action catches it and returns a value instead. Messages are built here, in a
 * pure module with no `server-only` import, so they can be unit-tested and so a
 * client component can import the type.
 */
import { LIMITS, userErrorMessage, type SkippedSong, type SkipReason } from '@discord-music/shared';

export type ActionResult =
  | { readonly status: 'idle' }
  | { readonly status: 'success'; readonly message: string }
  | { readonly status: 'error'; readonly message: string };

/** Initial `useActionState` value: nothing has been submitted yet. */
export const IDLE_RESULT: ActionResult = { status: 'idle' };

/**
 * Convert any thrown value into an error result.
 *
 * `userErrorMessage` only passes through messages of expected AppErrors (such
 * as Spotify's 403 explanation) and maps everything else to a generic line, so
 * internal details never reach the browser.
 */
export function errorResult(error: unknown): ActionResult {
  return { status: 'error', message: userErrorMessage(error) };
}

/** What an import or a re-sync from Spotify did. */
export interface SpotifyOutcome {
  readonly name: string;
  readonly status: 'imported' | 'updated' | 'up_to_date';
  readonly added: number;
  readonly removed: number;
  /** Songs in the playlist afterwards. */
  readonly total: number;
  /** Empty after an unchanged playlist, even if an earlier sync left songs out. */
  readonly skipped: readonly SkippedSong[];
  readonly notRead: number;
}

const songs = (count: number): string => `${String(count)} song${count === 1 ? '' : 's'}`;

/** In the order the reasons are listed. */
const SKIP_WORDS: Record<SkipReason, (count: number) => string> = {
  local_file: (count) => `local file${count === 1 ? '' : 's'}`,
  not_music: () => 'not music',
  unavailable: () => 'unavailable on Spotify',
  playlist_full: () => `over the ${String(LIMITS.PLAYLIST_MAX_TRACKS)}-song limit`,
};

function changeSentence({ name, status, added, removed, total }: SpotifyOutcome): string {
  if (status === 'imported') return `Imported “${name}” with ${songs(total)}.`;
  if (status === 'up_to_date') return 'Already up to date.';
  if (added > 0 && removed > 0) return `${songs(added)} added, ${String(removed)} removed.`;
  if (added > 0) return `${songs(added)} added.`;
  if (removed > 0) return `${songs(removed)} removed.`;
  return 'Song order updated.';
}

function spotifyResult(outcome: SpotifyOutcome): ActionResult {
  const { skipped, notRead } = outcome;
  const sentences = [changeSentence(outcome)];
  if (skipped.length > 0) {
    const reasons = Object.entries(SKIP_WORDS).flatMap(([reason, words]) => {
      const count = skipped.filter((song) => song.reason === reason).length;
      return count === 0 ? [] : [`${String(count)} ${words(count)}`];
    });
    sentences.push(`${songs(skipped.length)} skipped: ${reasons.join(', ')}.`);
  }
  if (notRead > 0) {
    const verb = notRead === 1 ? 'song on Spotify was' : 'songs on Spotify were';
    sentences.push(`${String(notRead)} more ${verb} not read.`);
  }
  return { status: 'success', message: sentences.join(' ') };
}

/** Message for a playlist imported from the Spotify list. */
export function importSuccessResult(outcome: SpotifyOutcome): ActionResult {
  return spotifyResult(outcome);
}

/** Message for a Re-sync of an already imported playlist. */
export function syncSuccessResult(outcome: SpotifyOutcome): ActionResult {
  return spotifyResult(outcome);
}
