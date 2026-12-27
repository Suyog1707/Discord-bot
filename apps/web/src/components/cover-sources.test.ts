import { describe, expect, it } from 'vitest';

import { coverSource, coverSources, mosaicSource } from './cover-sources';

const HASH = '8863bc11d2aa12b54f5aeb36';
const spotify = (code: string) => `https://i.scdn.co/image/ab67616d${code}${HASH}`;
const THUMB = 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg';

describe('coverSource', () => {
  it.each(['0000b273', '00001e02', '00004851'])('resizes Spotify art from %s', (code) => {
    expect(coverSource(spotify(code), 'small')).toBe(spotify('00004851'));
    expect(coverSource(spotify(code), 'medium')).toBe(spotify('00001e02'));
  });

  it.each([
    'https://i.ytimg.com/vi/dQw4w9WgXcQ/maxresdefault.jpg',
    'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg?sqp=abc&rs=def',
  ])('uses the barless YouTube thumbnail for %s', (url) => {
    expect(coverSource(url, 'small')).toBe(THUMB);
    expect(coverSource(url, 'medium')).toBe(THUMB);
  });

  it.each([
    spotify('0000ffff'),
    'https://i.scdn.co/image/ab6761610000e5eb8863bc11',
    'https://i.ytimg.com/vi/short/hqdefault.jpg',
    'https://example.com/a.jpg',
    '/logo.png',
    'not a url',
  ])('leaves %s alone', (url) => {
    expect(coverSource(url, 'small')).toBe(url);
  });
});

describe('coverSources', () => {
  const uri = 'https://youtu.be/dQw4w9WgXcQ';

  it('tries the sized picture, the original, then the YouTube thumbnail', () => {
    expect(coverSources({ url: spotify('0000b273'), uri, size: 'small' })).toEqual([
      spotify('00004851'),
      spotify('0000b273'),
      THUMB,
    ]);
  });

  it('lists each address once', () => {
    expect(coverSources({ url: THUMB, uri, size: 'medium' })).toEqual([THUMB]);
  });

  it.each([null, ''])('treats %j as no picture', (url) => {
    expect(coverSources({ url, size: 'small' })).toEqual([]);
    expect(coverSources({ url, uri, size: 'small' })).toEqual([THUMB]);
  });
});

describe('mosaicSource', () => {
  const hashes = ['a', 'b', 'c', 'd'].map((letter) => letter.repeat(24));
  const covers = ['0000b273', '00001e02', '00004851', '0000b273'].map(
    (code, index) => `https://i.scdn.co/image/ab67616d${code}${hashes[index] ?? ''}`,
  );
  const mosaic = `https://mosaic.scdn.co/300/${hashes.map((hash) => `ab67616d00001e02${hash}`).join('')}`;

  it('joins the first four album covers into one address', () => {
    expect(mosaicSource(covers)).toBe(mosaic);
    expect(mosaicSource([...covers, 'https://example.com/a.jpg'])).toBe(mosaic);
  });

  it.each([
    ['fewer than four', covers.slice(0, 3)],
    ['another host', [...covers.slice(0, 3), 'https://example.com/a.jpg']],
    ['an unknown size', [...covers.slice(0, 3), spotify('0000ffff')]],
    ['a short hash', [...covers.slice(0, 3), 'https://i.scdn.co/image/ab67616d0000b273abc']],
  ])('gives nothing for %s', (_, urls) => {
    expect(mosaicSource(urls)).toBeNull();
  });
});
