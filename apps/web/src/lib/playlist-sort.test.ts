import { describe, expect, it } from 'vitest';

import { parsePlaylistQuery, PLAYLIST_SORT_OPTIONS, PLAYLIST_SORTS } from './playlist-sort';

describe('parsePlaylistQuery', () => {
  it('reads the search and sort, taking the first of repeated values', () => {
    expect(parsePlaylistQuery({ q: '  abba ', sort: ['title', 'artist'] })).toEqual({
      q: 'abba',
      sort: 'title',
    });
  });

  it('falls back to the defaults for junk', () => {
    expect(parsePlaylistQuery({ sort: 'loudest' })).toEqual({ q: '', sort: 'position' });
    expect(parsePlaylistQuery({ q: 'a'.repeat(500) }).q).toHaveLength(200);
  });

  it('keeps no half of an emoji the cut fell inside', () => {
    expect(parsePlaylistQuery({ q: `${'a'.repeat(199)}😀` }).q).toBe('a'.repeat(199));
  });

  it('labels every sort', () => {
    expect(PLAYLIST_SORT_OPTIONS.map((option) => option.value)).toEqual([...PLAYLIST_SORTS]);
  });
});
