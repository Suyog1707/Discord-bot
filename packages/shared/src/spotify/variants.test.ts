import { describe, expect, it } from 'vitest';

import { recordingTitleKey, songFamilyKey } from './variants.js';

describe('recordingTitleKey', () => {
  it.each([
    ['Titanium', 'titanium'],
    ['  TITANIUM!  ', 'titanium'],
    ['Titanium (feat. Sia)', 'titanium'],
    ['Titanium [ft. Sia]', 'titanium'],
    ['Titanium (featuring Sia)', 'titanium'],
    ['Titanium - feat. Sia', 'titanium'],
    ['Titanium feat. Sia', 'titanium'],
    ['Titanium ft. Sia', 'titanium'],
    ['Hello (with Someone)', 'hello'],
    ['Hotel California - 2013 Remaster', 'hotel california'],
    ['Hotel California (Remastered 2011)', 'hotel california'],
    ['Hotel California - Remastered', 'hotel california'],
    ['Hotel California - Remastered Version', 'hotel california'],
    ['Hotel California (2009 Remaster)', 'hotel california'],
    ['Hotel California - Remastered 2011 (feat. X)', 'hotel california'],
    ['Hotel California - Remastered 2011 Version', 'hotel california'],
    ['Hotel California - Digitally Remastered', 'hotel california'],
    ['Hotel California - 2001 Remastered Edition', 'hotel california'],
    ['Hotel California - 2011 - Remaster', 'hotel california'],
    ['Hotel California Remastered', 'hotel california'],
  ])('reads %j as %j', (title, key) => {
    expect(recordingTitleKey(title)).toBe(key);
  });

  it.each([
    'Song (Radio Edit)',
    'Song - Extended Mix',
    'Song - Single Version',
    'Song (Mono)',
    'Song (Acoustic)',
    'Song - Live 1994',
    'Song - Alesso Remix',
  ])('keeps %j apart from the plain song', (title) => {
    expect(recordingTitleKey(title)).not.toBe('song');
  });

  it.each([
    ['Six Ft Under', 'six'],
    ['The Feat of Clay', 'the'],
    ['A Great Feat Indeed', 'a great'],
    ['Party Like 1999 Remastered', 'party like'],
  ])('keeps %j distinct from %j', (title, prefix) => {
    expect(recordingTitleKey(title)).not.toBe(prefix);
  });

  it('survives long whitespace runs quickly', () => {
    const start = Date.now();
    recordingTitleKey(`Song${' '.repeat(50_000)}x`);
    expect(Date.now() - start).toBeLessThan(500);
  });

  it('does not merge different songs that share words', () => {
    expect(recordingTitleKey('Titanium Heart')).not.toBe(recordingTitleKey('Titanium'));
    expect(recordingTitleKey('Hello')).toBe(recordingTitleKey('Hello (feat. X)'));
    expect(recordingTitleKey('Featuring')).toBe('featuring');
  });
});

describe('songFamilyKey', () => {
  it('groups every version of one song', () => {
    const key = songFamilyKey('Hotel California');
    for (const title of [
      'Hotel California - Live 1994',
      'Hotel California - 2013 Remaster',
      'Hotel California (feat. X)',
      'Hotel California (Radio Edit)',
    ]) {
      expect(songFamilyKey(title)).toBe(key);
    }
    expect(songFamilyKey('Hotel California Hotel')).not.toBe(key);
  });
});
