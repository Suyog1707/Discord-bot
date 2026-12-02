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
