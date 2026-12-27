import { describe, expect, it, vi } from 'vitest';

import { LIKED_SONGS_ID, readSpotifySongs } from './read-songs.js';

const track = (id: string) => ({
  id,
  name: `Song ${id}`,
  duration_ms: 1000,
  artists: [{ name: 'One' }, { name: 'Two' }],
  album: { images: [{ url: 'https://img/1' }] },
  external_urls: { spotify: `https://open.spotify.com/track/${id}` },
});
const entries = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => ({ item: track(String(from + index)) }));
const pages = (...answers: unknown[]) => {
  let call = 0;
  return vi.fn((_url: string) => Promise.resolve(answers[call++]));
};

describe('readSpotifySongs', () => {
  it('follows the pages of a playlist in order', async () => {
    const get = pages(
      { items: entries(0, 50), next: 'https://api.spotify.com/v1/page2', total: 51 },
      { items: entries(50, 1), next: null, total: 51 },
    );
    const list = await readSpotifySongs(get, 'a b');
    expect(get.mock.calls).toEqual([
      ['/playlists/a%20b/items?limit=50'],
      ['https://api.spotify.com/v1/page2'],
    ]);
    expect(list.songs).toHaveLength(51);
    expect(list).toMatchObject({ skipped: [], complete: true, notRead: 0 });
    expect(list.songs[0]).toEqual({
      spotifyId: '0',
      title: 'Song 0',
      author: 'One, Two',
      durationMs: 1000,
      uri: 'https://open.spotify.com/track/0',
      artworkUrl: 'https://img/1',
    });
  });

  it('reads Liked Songs from the saved tracks', async () => {
    const get = pages({ items: [{ track: track('1') }], next: null, total: 1 });
    const list = await readSpotifySongs(get, LIKED_SONGS_ID);
    expect(get).toHaveBeenCalledWith('/me/tracks?limit=50');
    expect(list.songs).toHaveLength(1);
  });

  it('says why each entry was left out', async () => {
    const get = pages({
      items: [
        { item: track('1') },
        null,
        { item: null },
        { item: { ...track('x'), id: null, name: 'Mine', is_local: true } },
        { item: { ...track('x'), id: null, name: 'Gone' } },
        { item: { id: 'ep', name: 'Episode', duration_ms: 5 } },
      ],
      next: null,
      total: 6,
    });
    const list = await readSpotifySongs(get, 'p');
    expect(list.skipped).toEqual([
      { title: 'Song number 2 in the playlist', artist: '', reason: 'unavailable' },
      { title: 'Song number 3 in the playlist', artist: '', reason: 'unavailable' },
      { title: 'Mine', artist: 'One, Two', reason: 'local_file' },
      { title: 'Gone', artist: 'One, Two', reason: 'unavailable' },
      { title: 'Episode', artist: '', reason: 'not_music' },
    ]);
    expect(list.complete).toBe(false);
  });

  it.each([
    ['a null entry', null],
    ['a null item', { item: null }],
    ['a song without an id', { item: { ...track('x'), id: null } }],
  ])('is not complete with %s', async (_case, entry) => {
    const page = { items: [{ item: track('1') }, entry], next: null, total: 2 };
    expect((await readSpotifySongs(pages(page), 'p')).complete).toBe(false);
  });

  it('stays complete with local files and episodes', async () => {
    const page = {
      items: [
        { item: track('1') },
        { item: { ...track('x'), id: null, is_local: true } },
        { item: { id: 'ep', name: 'Episode', duration_ms: 5 } },
      ],
      next: null,
      total: 3,
    };
    const list = await readSpotifySongs(pages(page), 'p');
    expect(list.skipped).toHaveLength(2);
    expect(list.complete).toBe(true);
  });

  it('is complete for an empty playlist', async () => {
    const list = await readSpotifySongs(pages({ items: [], next: null, total: 0 }), 'p');
    expect(list).toEqual({ songs: [], skipped: [], complete: true, notRead: 0 });
  });

  it('stops at the cap, counting unusable entries', async () => {
    const get = pages({ items: [null, ...entries(0, 2)], next: 'more', total: 10 });
    const list = await readSpotifySongs(get, 'p', 3);
    expect(get).toHaveBeenCalledTimes(1);
    expect(list.songs).toHaveLength(2);
    expect(list).toMatchObject({ complete: false, notRead: 7 });
  });

  it.each([
    ['more pages past the cap', { items: entries(0, 2), next: 'more' }, 2],
    ['more entries past the cap', { items: entries(0, 3), next: null }, 2],
    ['fewer entries than reported', { items: entries(0, 2), next: null, total: 3 }, 10],
    ['nothing and no total', { items: [], next: null }, 10],
    ['no usable song', { items: [null], next: null, total: 1 }, 10],
  ])('is not complete with %s', async (_case, page, cap) => {
    const list = await readSpotifySongs(pages(page), 'p', cap);
    expect(list.complete).toBe(false);
  });

  it('is complete when the cap falls exactly on the end', async () => {
    const list = await readSpotifySongs(
      pages({ items: entries(0, 2), next: null, total: 2 }),
      'p',
      2,
    );
    expect(list.complete).toBe(true);
  });

  it('refuses an empty answer for a playlist with songs', async () => {
    await expect(readSpotifySongs(pages({ items: [], next: null, total: 4 }), 'p')).rejects.toThrow(
      'sent no songs',
    );
  });

  it('refuses a missing item list and a repeated page', async () => {
    await expect(readSpotifySongs(pages({ next: null }), 'p')).rejects.toThrow(
      'own or collaborate',
    );
    const page = { items: entries(0, 1), next: 'again' };
    await expect(readSpotifySongs(pages(page, page), 'p')).rejects.toThrow('repeated');
  });
});
