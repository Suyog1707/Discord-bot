/**
 * Songs of a playlist that were asked for but not added, and the message that
 * lists them. "Queued 97 of 100" leaves the listener hunting for three songs;
 * naming them, with the reason, does not.
 */
export interface LeftOutSong {
  readonly title: string;
  readonly artist: string;
  readonly reason: string;
}

export const LEFT_OUT = {
  queueFull: 'The queue is full',
  playlistFull: 'The playlist is full',
  noMatch: 'No match found to play',
  localFile: 'A file from your own device, not on Spotify',
  notMusic: 'Not a music track (for example a podcast)',
  removed: 'No longer available on Spotify',
} as const;

/** The parts of a Spotify playlist entry that say why it cannot be used. */
interface SpotifyEntry {
  readonly name?: string;
  readonly is_local?: boolean;
  readonly artists?: readonly { readonly name: string }[];
}

/** Describe an unusable playlist entry. `position` counts from 1. */
export function unusableSpotifyEntry(entry: SpotifyEntry | null, position: number): LeftOutSong {
  const reason =
    entry === null
      ? LEFT_OUT.removed
      : entry.is_local === true
        ? LEFT_OUT.localFile
        : LEFT_OUT.notMusic;
  return {
    // Spotify sends nothing at all for a removed song; its place is all we know.
    title: entry?.name ?? `Song number ${String(position)} in the playlist`,
    artist: (entry?.artists ?? []).map((artist) => artist.name).join(', '),
    reason,
  };
}

/** Names shown in the message; a longer list is attached as a file. */
const NAMES_IN_MESSAGE = 15;
const NAME_LENGTH = 80;

function nameOf(song: LeftOutSong): string {
  return song.artist === '' ? song.title : `${song.title} — ${song.artist}`;
}

function listByReason(
  songs: readonly LeftOutSong[],
  heading: (reason: string) => string,
  line: (song: LeftOutSong) => string,
): string {
  return [...new Set(songs.map((song) => song.reason))]
    .map((reason) =>
      [
        heading(reason),
        ...songs.filter((song) => song.reason === reason).map((song) => line(song)),
      ].join('\n'),
    )
    .join('\n');
}

/** `message`, followed by the songs that were not added, if there are any. */
export function withLeftOut(
  message: string,
  songs: readonly LeftOutSong[],
): { content: string; files?: { attachment: Buffer; name: string }[] } {
  if (songs.length === 0) return { content: message };

  const list = listByReason(
    songs.slice(0, NAMES_IN_MESSAGE),
    (reason) => `**${reason}:**`,
    (song) => {
      const name = nameOf(song);
      return `• ${name.length > NAME_LENGTH ? `${name.slice(0, NAME_LENGTH - 1)}…` : name}`;
    },
  );
  const more = songs.length - NAMES_IN_MESSAGE;
  const content =
    `${message}\n\n⚠️ **${String(songs.length)}** song(s) were not added.\n${list}` +
    (more > 0 ? `\n…and ${String(more)} more. The full list is in the attached file.` : '');
  if (more <= 0) return { content };

  const file = listByReason(
    songs,
    (reason) => `${reason}:`,
    (song) => `- ${nameOf(song)}`,
  );
  return {
    content,
    files: [{ attachment: Buffer.from(`${file}\n`, 'utf8'), name: 'songs-not-added.txt' }],
  };
}
