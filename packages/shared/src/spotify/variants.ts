/**
 * Which version markers mean "a different recording", and where they appear.
 *
 * The one definition of the set, shared by the bot's playback matcher, the
 * metadata providers and the Spotify ranking in `search.ts`, so a typed
 * "Song X live" and a catalogue title "Song X (Live)" are read the same way
 * everywhere.
 */

/**
 * Variants that mean a different recording rather than a different master.
 *
 * Deliberately conservative: "radio edit", "extended", "remastered" and
 * "version" are the same performance edited or re-mastered, so they are not
 * here. "reprise" and "demo" are not scanned for either, because neither is
 * treated as a different recording by the playback matcher and the two sides
 * must agree.
 */
export const HARD_VARIANTS: ReadonlySet<string> = new Set([
  'live',
  'cover',
  'karaoke',
  'instrumental',
  'remix',
  'acoustic',
  'unplugged',
  'mashup',
  'nightcore',
  'sped-up',
  'slowed',
  'reverb',
  'lofi',
]);

/**
 * Word-boundary patterns for the variant markers, scanned against raw titles
 * and raw user queries.
 *
 * The matcher's `identityOf` alone is not enough: it strips a whole bracket
 * group when the group contains noise words, so "(Official Remix Audio)" loses
 * its `remix` marker along with the "official" and "audio". Scanning raw text
 * recovers exactly those.
 */
export const RAW_VARIANT_PATTERNS: readonly (readonly [string, RegExp])[] = [
  ['remix', /\bremix(?:ed)?\b/iu],
  ['live', /\blive\b/iu],
  ['acoustic', /\bacoustic\b/iu],
  ['unplugged', /\bunplugged\b/iu],
  ['cover', /\bcover\b/iu],
  ['instrumental', /\binstrumental\b/iu],
  ['karaoke', /\bkaraoke\b/iu],
  ['sped-up', /\bsped[\s-]*up\b/iu],
  ['slowed', /\bslowed\b/iu],
  ['reverb', /\breverb\b/iu],
  ['mashup', /\bmash[\s-]?up\b/iu],
  ['lofi', /\blo[\s-]?fi\b/iu],
  ['nightcore', /\bnightcore\b/iu],
];

/**
 * Version markers the user typed for themselves.
 *
 * "Song X remix" and "Song X live" are requests, not accidents.
 */
export function requestedVariantsOf(rawQuery: string): ReadonlySet<string> {
  const found = new Set<string>();
  for (const [marker, pattern] of RAW_VARIANT_PATTERNS) {
    if (pattern.test(rawQuery)) found.add(marker);
  }
  return found;
}

/**
 * Hard variant markers a title shows that the user did not ask for.
 *
 * Empty for an original recording, or when every marker was requested.
 */
export function introducedHardVariants(
  title: string,
  requested: ReadonlySet<string>,
): readonly string[] {
  return [...requestedVariantsOf(title)].filter(
    (mark) => HARD_VARIANTS.has(mark) && !requested.has(mark),
  );
}

/**
 * A title with its version decoration removed: bracketed asides and a trailing
 * " - suffix" ("Song (Acoustic)", "Song - Live 1994" -> "Song"). Equal to the
 * input (trimmed) when there is nothing to strip.
 */
export function baseTitleOf(title: string): string {
  return title
    .replace(/[([{][^)\]}]*[)\]}]/gu, ' ')
    .replace(/\s+[-\u2013\u2014]\s+.*$/u, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

/*
 * All patterns below run on a title whose whitespace is already collapsed to
 * single spaces, so they use a literal space (never `\s+`) and cannot backtrack
 * quadratically on long whitespace runs.
 */

/**
 * A credit clause inside brackets or after a dash: "feat. X", "ft X",
 * "featuring X", and, in brackets only, "with X". The clause names who else
 * performs on the SAME recording.
 */
const CREDIT_START = String.raw`(?:feat|ft|featuring)\b\.?`;

/**
 * A re-mastering note, used only inside a bracket or dash clause: "Remastered",
 * "2013 Remaster", "Remastered 2011", "Remastered Version", "Digital(ly)
 * Remaster(ed)", "2001 Remastered Edition", "2011 - Remaster". The same
 * performance, re-mastered. Anniversary forms are not handled.
 */
const REMASTER_NOTE = String.raw`(?:\d{4}(?: [-–—])? )?(?:digitall?y )?(?:digital )?remaster(?:ed)?(?: (?:version|edition))?(?: \d{4})?(?: (?:version|edition))?`;

const BRACKETED_SAME_RECORDING = new RegExp(
  String.raw`[([{] ?(?:(?:${CREDIT_START}|with )[^)\]}]*|${REMASTER_NOTE}) ?[)\]}]`,
  'giu',
);
const DASHED_SAME_RECORDING = new RegExp(
  String.raw` [-–—] (?:${CREDIT_START}.*|${REMASTER_NOTE})$`,
  'iu',
);
/** Unbracketed, undashed: only the unmistakable "feat." / "ft." / "featuring". */
const BARE_CREDIT = / (?:feat\.|ft\.|featuring) .*$/iu;
/** Unbracketed: the word alone, never a year ("Party Like 1999 Remastered"). */
const BARE_REMASTER = / (?:digitall?y )?remaster(?:ed)?(?: (?:version|edition))?$/iu;

/**
 * A title reduced to the identity of its RECORDING: case-folded, punctuation
 * and extra whitespace gone, and everything that does not change the
 * recording removed.
 *
 * Stripped (same performance, different label on it):
 * - credit clauses: "(feat. Sia)", "[ft. X]", "(with X)", "- feat. X",
 *   a bare trailing "feat. X";
 * - re-mastering notes: "- 2013 Remaster", "(Remastered 2011)", "- Remastered",
 *   "(Remastered Version)", "(2009 Remaster)".
 *
 * Deliberately NOT stripped: radio edit, extended mix, edit, single/album
 * version, mono/stereo (different edits or mixes, so the title is not the same
 * recording) and every hard variant (live, acoustic, remix, ...). A bracketed
 * "(With You)" is read as a credit; the artist check at the call sites keeps
 * that from matching a different artist's song. "Titanium" and "Titanium
 * Heart" stay different keys: only whole clauses are removed, never words.
 */
export function recordingTitleKey(title: string): string {
  let text = title.replace(/\s+/gu, ' ').trim().replace(BRACKETED_SAME_RECORDING, ' ').trim();
  // A suffix can chain ("Song - Remastered 2011 (feat. X)"): repeat to a fixpoint.
  for (let previous = ''; previous !== text;) {
    previous = text;
    text = text
      .replace(DASHED_SAME_RECORDING, '')
      .replace(BARE_CREDIT, '')
      .replace(BARE_REMASTER, '');
  }
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * The key a song's versions share: `recordingTitleKey` of the title with all
 * version decoration (`baseTitleOf`) removed. "Hotel California - Live 1994",
 * "Hotel California - 2013 Remaster" and "Hotel California (feat. X)" share
 * one key.
 */
export function songFamilyKey(title: string): string {
  return recordingTitleKey(baseTitleOf(title));
}
