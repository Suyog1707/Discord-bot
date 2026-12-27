import { describe, expect, it } from 'vitest';

import { findPlaylists, groupByFolder, libraryUrl, parseLibraryQuery } from './playlist-library';

const list = (
  name: string,
  trackCount: number,
  day: number,
  folder: string | null = null,
  description: string | null = null,
) => ({ name, trackCount, folder, description, updatedAt: new Date(Date.UTC(2026, 0, day)) });

const all = [
  list('Beta', 5, 3, 'Chill'),
  list('alpha', 9, 1, null, 'Rainy days'),
  list('Gamma', 1, 2, 'Active'),
];
const names = (items: readonly { name: string }[]) => items.map((item) => item.name);

describe('the playlist library', () => {
  it('reads the address, falling back on junk', () => {
    expect(parseLibraryQuery({})).toEqual({ q: '', sort: 'updated' });
    expect(parseLibraryQuery({ q: ['  mix ', 'x'], sort: 'nope' })).toEqual({
      q: 'mix',
      sort: 'updated',
    });
    expect(parseLibraryQuery({ q: 'a'.repeat(300), sort: 'tracks' }).q).toHaveLength(200);
  });

  it('keeps no half of an emoji the cut fell inside', () => {
    expect(parseLibraryQuery({ q: `${'a'.repeat(199)}😀` }).q).toBe('a'.repeat(199));
  });

  it('writes the address without the defaults', () => {
    expect(libraryUrl('/p', { q: '', sort: 'updated' })).toBe('/p');
    expect(libraryUrl('/p', { q: 'a b', sort: 'name' })).toBe('/p?q=a+b&sort=name');
  });

  it('sorts', () => {
    expect(names(findPlaylists(all, { q: '', sort: 'updated' }))).toEqual([
      'Beta',
      'Gamma',
      'alpha',
    ]);
    expect(names(findPlaylists(all, { q: '', sort: 'name' }))).toEqual(['alpha', 'Beta', 'Gamma']);
    expect(names(findPlaylists(all, { q: '', sort: 'tracks' }))).toEqual([
      'alpha',
      'Beta',
      'Gamma',
    ]);
  });

  it('searches name, description and folder', () => {
    const find = (q: string) => names(findPlaylists(all, { q, sort: 'name' }));
    expect(find('GAM')).toEqual(['Gamma']);
    expect(find('rainy')).toEqual(['alpha']);
    expect(find('chill')).toEqual(['Beta']);
    expect(find('zzz')).toEqual([]);
  });

  it('groups by folder, unfiled first', () => {
    expect(groupByFolder(all).map((group) => group.folder)).toEqual([null, 'Active', 'Chill']);
  });
});
