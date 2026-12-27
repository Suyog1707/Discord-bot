import { describe, expect, it } from 'vitest';

import {
  DEFAULT_SORT,
  parseSongQuery,
  SEARCH_MAX,
  SONG_SORT_OPTIONS,
  SONG_SORTS,
} from './song-sort';

describe('parseSongQuery', () => {
  it('keeps a known sort and trims the search', () => {
    expect(parseSongQuery({ q: '  a b ', sort: 'artist' })).toEqual({ q: 'a b', sort: 'artist' });
    expect(parseSongQuery({ q: ['x', 'y'], sort: ['title'] })).toEqual({ q: 'x', sort: 'title' });
  });

  it('falls back on junk and cuts a long search', () => {
    expect(parseSongQuery({ sort: 'random' })).toEqual({ q: '', sort: DEFAULT_SORT });
    expect(parseSongQuery({ q: 'x'.repeat(500) }).q).toHaveLength(SEARCH_MAX);
  });

  it('never leaves half an emoji behind', () => {
    const q = `${'x'.repeat(SEARCH_MAX - 1)}\u{1F3B5}`;
    expect(parseSongQuery({ q }).q).toBe('x'.repeat(SEARCH_MAX - 1));
    expect(parseSongQuery({ q: 'a\uD83C b\u{1F3B5}' }).q).toBe('a b\u{1F3B5}');
  });

  it('labels every sort', () => {
    expect(SONG_SORT_OPTIONS.map((option) => option.value)).toEqual([...SONG_SORTS]);
  });
});
