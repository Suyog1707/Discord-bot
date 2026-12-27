import { planPlaylistSync, type SavedPlaylistRow, type SyncPlan } from '@discord-music/database';
import { describe, expect, it } from 'vitest';

/** The planning lives in the database package, which has no test runner. */

const song = (id: string, title = `Title ${id}`, author = 'Artist') => ({
  spotifyId: id,
  title,
  author,
  durationMs: 1000,
  uri: null,
  artworkUrl: null,
});
type Seed = Omit<SavedPlaylistRow, 'position'>;
const synced = (id: string, title = `Title ${id}`): Seed => ({
  id: `row-${id}`,
  identifier: `spotify:track:${id}`,
  title,
  author: 'Artist',
  fromSpotify: true,
});
const own = (id: string, title = `Own ${id}`, identifier = `youtube:${id}`): Seed => ({
  id,
  identifier,
  title,
  author: 'Artist',
  fromSpotify: false,
});
const rows = (...seeds: Seed[]): SavedPlaylistRow[] =>
  seeds.map((seed, position) => ({ ...seed, position }));
/** Row ids as they are; songs to insert as `+id`. */
const shape = (plan: SyncPlan) =>
  plan.order.map((entry) => ('rowId' in entry ? entry.rowId : `+${entry.song.spotifyId}`));

describe('planPlaylistSync', () => {
  it('follows the order on Spotify', () => {
    const plan = planPlaylistSync(rows(synced('a'), synced('b')), [song('b'), song('a')], true);
    expect(shape(plan)).toEqual(['row-b', 'row-a']);
    expect(plan.removeIds).toEqual([]);
  });

  it('brings back a song removed by hand', () => {
    const plan = planPlaylistSync(rows(synced('b')), [song('a'), song('b')], true);
    expect(shape(plan)).toEqual(['+a', 'row-b']);
  });

  it('removes a song gone from Spotify', () => {
    const plan = planPlaylistSync(rows(synced('a'), synced('b')), [song('b')], true);
    expect(shape(plan)).toEqual(['row-b']);
    expect(plan.removeIds).toEqual(['row-a']);
  });

  it('keeps own songs last, in their order', () => {
    const plan = planPlaylistSync(rows(own('x'), synced('a'), own('y')), [song('a')], true);
    expect(shape(plan)).toEqual(['row-a', 'x', 'y']);
    expect(plan.removeIds).toEqual([]);
  });

  it('keeps an own song once when Spotify lists it, by id', () => {
    const saved = rows(own('x', 'Anything', 'spotify:track:a'));
    expect(shape(planPlaylistSync(saved, [song('z'), song('a')], true))).toEqual(['+z', 'x']);
  });

  it('keeps an own song once when Spotify lists it, by name', () => {
    const saved = rows(own('x', 'Hello (Official Video)'));
    expect(shape(planPlaylistSync(saved, [song('a', 'Hello')], true))).toEqual(['x']);
  });

  it('matches by id before name', () => {
    const saved = rows(own('x', 'Hello', 'spotify:track:b'));
    const plan = planPlaylistSync(saved, [song('a', 'Hello'), song('b', 'Hello')], true);
    expect(shape(plan)).toEqual(['+a', 'x']);
  });

  it('does not merge two different remixes', () => {
    const saved = rows(own('x', 'Hello (Club Remix)'));
    const plan = planPlaylistSync(saved, [song('a', 'Hello (Radio Remix)')], true);
    expect(shape(plan)).toEqual(['+a', 'x']);
    const same = planPlaylistSync(saved, [song('a', ' hello (club remix) ')], true);
    expect(shape(same)).toEqual(['x']);
  });

  it('lists a song twice when Spotify does', () => {
    const plan = planPlaylistSync(rows(synced('a')), [song('a'), song('a')], true);
    expect(shape(plan)).toEqual(['row-a', '+a']);
    const fewer = planPlaylistSync(
      rows(synced('a'), { ...synced('a'), id: 'second' }),
      [song('a')],
      true,
    );
    expect(fewer.removeIds).toEqual(['second']);
  });

  it.each([
    ['by id', own('x', 'Title a', 'spotify:track:a')],
    ['by name', own('x', 'Title a')],
  ])('does not swap an own copy and a synced one, matched %s', (_case, mine) => {
    const plan = planPlaylistSync(rows(mine, synced('a')), [song('a'), song('a')], true);
    expect(shape(plan)).toEqual(['x', 'row-a']);
  });

  it('never drops a saved song to make room in a full playlist', () => {
    const saved = rows(synced('b'), synced('c'), own('x'));
    const plan = planPlaylistSync(saved, [song('a'), song('b'), song('c'), song('d')], true, 3);
    expect(shape(plan)).toEqual(['row-b', 'row-c', 'x']);
    expect(plan.removeIds).toEqual([]);
    expect(plan.notAdded.map((entry) => entry.spotifyId)).toEqual(['a', 'd']);
  });

  it('gives the room left to new songs in Spotify order', () => {
    const plan = planPlaylistSync(rows(synced('c')), [song('a'), song('b'), song('c')], true, 2);
    expect(shape(plan)).toEqual(['+a', 'row-c']);
    expect(plan.notAdded.map((entry) => entry.spotifyId)).toEqual(['b']);
  });

  it('deletes nothing after an incomplete read', () => {
    const saved = rows(own('x'), synced('a'), synced('b'), synced('c'));
    const plan = planPlaylistSync(saved, [song('new'), song('c')], false);
    expect(shape(plan)).toEqual(['+new', 'row-c', 'row-a', 'row-b', 'x']);
    expect(plan.removeIds).toEqual([]);
    // The unseen rows take room too.
    expect(shape(planPlaylistSync(saved, [song('new'), song('c')], false, 4))).toEqual([
      'row-c',
      'row-a',
      'row-b',
      'x',
    ]);
  });
});
