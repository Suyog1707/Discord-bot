import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Redis } from '@discord-music/shared/redis';

vi.mock('../config/env.js', () => ({
  isProduction: () => true,
  getEnv: () => ({
    LOG_LEVEL: 'silent',
    SPOTIFY_CLIENT_ID: 'client-id',
    SPOTIFY_CLIENT_SECRET: 'client-secret',
    SPOTIFY_PLAYLIST_MAX_TRACKS: 100,
  }),
}));

import {
  bestSpotifyMatch,
  clearSpotifySearchCache,
  normaliseSpotifySearchQuery,
  pickBestSpotifyResult,
  searchSpotifyBest,
  setSharedSpotifySearchCache,
  type SpotifySearchPage,
} from './spotify-resolver.js';
import { SharedCacheTier, sharedCacheKey } from './shared-cache.js';

const url = (kind: string, id: string): string => `https://open.spotify.com/${kind}/${id}`;

function track(name: string, artists: readonly string[], popularity: number, id: string) {
  return {
    name,
    artists: artists.map((artist) => ({ name: artist })),
    popularity,
    external_urls: { spotify: url('track', id) },
  };
}

function album(name: string, artists: readonly string[], albumType: string, id: string) {
  return {
    name,
    artists: artists.map((artist) => ({ name: artist })),
    album_type: albumType,
    external_urls: { spotify: url('album', id) },
  };
}

function artist(name: string, popularity: number, id: string) {
  return { name, popularity, external_urls: { spotify: url('artist', id) } };
}

function playlist(name: string, id: string) {
  return { name, external_urls: { spotify: url('playlist', id) } };
}

describe('pickBestSpotifyResult', () => {
  // The headline requirement: "/play Parwana" must be able to find the ALBUM
  // named Parwana, even though tracks of that name are individually popular.
  it('prefers an exactly-named full album over an exactly-named track', () => {
    const page: SpotifySearchPage = {
      tracks: { items: [track('Parwana', ['Aditya Rikhari'], 80, 't1')] },
      albums: { items: [album('Parwana', ['Aditya Rikhari'], 'album', 'a1')] },
    };

    const best = pickBestSpotifyResult('Parwana', page);
    expect(best?.kind).toBe('album');
    expect(best?.url).toBe(url('album', 'a1'));
  });

  it('does not let a single/EP outrank the exactly-named track', () => {
    const page: SpotifySearchPage = {
      tracks: { items: [track('Husn', ['Anuv Jain'], 85, 't1')] },
      albums: { items: [album('Husn', ['Anuv Jain'], 'single', 'a1')] },
    };

    expect(pickBestSpotifyResult('Husn', page)?.kind).toBe('track');
  });

  // "/play Parwana Arijit Singh" — both words groups must count: the track
  // whose title AND artist cover the query beats an exact-name album by
  // somebody else.
  it('prioritises title + artist matches over a name-only match', () => {
    const page: SpotifySearchPage = {
      tracks: {
        items: [
          track('Parwana', ['Arijit Singh'], 60, 't1'),
          track('Parwana', ['Aditya Rikhari'], 90, 't2'),
        ],
      },
      albums: { items: [album('Parwana', ['Aditya Rikhari'], 'album', 'a1')] },
    };

    const best = pickBestSpotifyResult('Parwana Arijit Singh', page);
    expect(best?.url).toBe(url('track', 't1'));
  });

  it('resolves a bare artist name to the artist', () => {
    const page: SpotifySearchPage = {
      artists: { items: [artist('Arijit Singh', 92, 'ar1')] },
      playlists: { items: [playlist('Arijit Singh', 'p1')] },
      tracks: { items: [track('Tum Hi Ho', ['Arijit Singh'], 88, 't1')] },
    };

    expect(pickBestSpotifyResult('Arijit Singh', page)?.kind).toBe('artist');
  });

  it('breaks exact-match ties by popularity', () => {
    const page: SpotifySearchPage = {
      tracks: {
        items: [
          track('Believer', ['Copycat Covers'], 10, 't-cover'),
          track('Believer', ['Imagine Dragons'], 95, 't-real'),
        ],
      },
    };

    expect(pickBestSpotifyResult('Believer', page)?.url).toBe(url('track', 't-real'));
  });

  it('accepts a strong textual match when nothing is exact', () => {
    const page: SpotifySearchPage = {
      tracks: { items: [track('Shape of You', ['Ed Sheeran'], 90, 't1')] },
    };

    expect(pickBestSpotifyResult('shape of you ed sheeran', page)?.url).toBe(url('track', 't1'));
  });

  it('lets a playlist win only when nothing better matches', () => {
    const page: SpotifySearchPage = {
      tracks: { items: [track('Completely Different Song', ['Someone'], 90, 't1')] },
      playlists: { items: [playlist('lofi beats to study to', 'p1')] },
    };

    expect(pickBestSpotifyResult('lofi beats to study to', page)?.kind).toBe('playlist');
  });

  // Returning null is what hands the query to the provider-search fallback —
  // a bad guess here would hijack every query Spotify has no answer for.
  it('returns null when no result credibly matches', () => {
    const page: SpotifySearchPage = {
      tracks: { items: [track('Unrelated Anthem', ['Somebody'], 99, 't1')] },
      playlists: { items: [playlist('Random Mix', 'p1')] },
    };

    expect(pickBestSpotifyResult('zxqv wmbtl kkjhg', page)).toBeNull();
  });

  it('ranks the full suggestion list most-relevant first', async () => {
    const { rankSpotifyResults } = await import('./spotify-resolver.js');
    const page: SpotifySearchPage = {
      tracks: { items: [track('Parwana', ['Aditya Rikhari'], 80, 't1')] },
      albums: { items: [album('Parwana', ['Aditya Rikhari'], 'album', 'a1')] },
      playlists: { items: [playlist('parwana vibes', 'p1')] },
    };

    const ranked = rankSpotifyResults('Parwana', page);
    expect(ranked.map((hit) => hit.kind)).toEqual(['album', 'track', 'playlist']);
  });

  // Spotify routinely returns the same song several times — the same track id
  // through different ranking paths, and the same recording as single, album
  // cut and remaster. The user must see one official result, once.
  it('deduplicates the same track id returned twice', async () => {
    const { rankSpotifyResults } = await import('./spotify-resolver.js');
    const page: SpotifySearchPage = {
      tracks: {
        items: [
          track('Blinding Lights', ['The Weeknd'], 95, 'same-id'),
          track('Blinding Lights', ['The Weeknd'], 95, 'same-id'),
        ],
      },
    };

    const ranked = rankSpotifyResults('Blinding Lights', page);
    expect(ranked).toHaveLength(1);
    expect(ranked[0]?.url).toBe(url('track', 'same-id'));
  });

  it('collapses equivalent versions of one song to the most relevant', async () => {
    const { rankSpotifyResults } = await import('./spotify-resolver.js');
    const page: SpotifySearchPage = {
      tracks: {
        items: [
          track('Blinding Lights', ['The Weeknd'], 96, 'official'),
          track('Blinding Lights', ['The Weeknd'], 60, 'album-cut'),
          track('Blinding Lights (Remastered)', ['The Weeknd'], 40, 'remaster'),
        ],
      },
    };

    const ranked = rankSpotifyResults('Blinding Lights', page);
    const trackHits = ranked.filter((hit) => hit.kind === 'track');
    // One song, one result — and the survivor is the top-ranked (most
    // popular) version, not whichever the API listed first.
    expect(trackHits).toHaveLength(1);
    expect(trackHits[0]?.url).toBe(url('track', 'official'));
  });

  it('keeps genuinely different songs and kinds apart', async () => {
    const { rankSpotifyResults } = await import('./spotify-resolver.js');
    const page: SpotifySearchPage = {
      tracks: {
        items: [
          track('Blinding Lights', ['The Weeknd'], 96, 't1'),
          track('Blinding Lights', ['Some Cover Band'], 30, 't2'),
        ],
      },
      albums: { items: [album('Blinding Lights', ['The Weeknd'], 'single', 'a1')] },
    };

    const ranked = rankSpotifyResults('Blinding Lights', page);
    // Different artist = different song; an album is a different kind.
    expect(ranked).toHaveLength(3);
  });

  it('tolerates null rows and missing sections', () => {
    const page: SpotifySearchPage = {
      tracks: { items: [null, track('Parwana', ['Aditya Rikhari'], 50, 't1')] },
      playlists: { items: [null] },
    };

    expect(pickBestSpotifyResult('Parwana', page)?.url).toBe(url('track', 't1'));
  });
});

describe('bestSpotifyMatch', () => {
  /**
   * `/search` answers with whole track objects, so a free-text /play that lands
   * on a track already has what `/tracks/{id}` would return. Keeping it is a
   * Spotify request, and the account lookup in front of it, not made.
   */
  it('keeps the matched track’s details so they need not be fetched again', () => {
    const page = {
      tracks: {
        items: [
          {
            ...track('Blinding Lights', ['The Weeknd'], 95, 'bl'),
            id: 'bl',
            duration_ms: 200_040,
            external_ids: { isrc: 'USUG11904206' },
            album: { name: 'After Hours', images: [{ url: 'https://i.scdn.co/image/cover' }] },
          },
        ],
      },
      // The whole track object `/search` really returns, beyond the ranking slice.
    } as unknown as SpotifySearchPage;

    expect(bestSpotifyMatch('Blinding Lights', page)).toMatchObject({
      kind: 'track',
      url: url('track', 'bl'),
      track: {
        title: 'Blinding Lights',
        artist: 'The Weeknd',
        durationMs: 200_040,
        isrc: 'USUG11904206',
        album: 'After Hours',
        artworkUrl: 'https://i.scdn.co/image/cover',
        spotifyId: 'bl',
        spotifyUrl: url('track', 'bl'),
      },
    });
  });

  it('attaches nothing when the best match is not a track', () => {
    const page: SpotifySearchPage = {
      albums: { items: [album('Parwana', ['Aditya Rikhari'], 'album', 'a1')] },
    };

    const match = bestSpotifyMatch('Parwana', page);

    expect(match?.kind).toBe('album');
    expect(match?.track).toBeUndefined();
  });

  it('leaves the track to be fetched when the response lacks its runtime', () => {
    // Only the slice ranking reads — no runtime to match playback against.
    const page: SpotifySearchPage = {
      tracks: { items: [track('Parwana', ['Aditya Rikhari'], 50, 't1')] },
    };

    expect(bestSpotifyMatch('Parwana', page)?.track).toBeUndefined();
  });
});

describe('searchSpotifyBest caching', () => {
  const TRACK_PAGE = {
    tracks: {
      items: [
        {
          ...track('Tum Hi Ho', ['Arijit Singh'], 90, 't1'),
          id: 't1',
          duration_ms: 262_000,
          album: { name: 'Aashiqui 2', images: [{ url: 'https://img/1.png' }] },
          external_ids: { isrc: 'INT101300001' },
        },
      ],
    },
  };

  function respond(search: () => Response): ReturnType<typeof vi.fn> {
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const target =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (target.includes('/api/token')) {
        return Promise.resolve(
          new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 }),
        );
      }
      return Promise.resolve(search());
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  }

  const ok = (body: unknown) => (): Response => new Response(JSON.stringify(body), { status: 200 });
  const searchCalls = (mock: ReturnType<typeof vi.fn>): number =>
    mock.mock.calls.filter(([u]) => String(u).includes('/search')).length;

  function fakeRedis(stored: string | null = null) {
    return {
      status: 'ready',
      get: vi.fn(() => Promise.resolve(stored)),
      set: vi.fn(() => Promise.resolve('OK')),
    };
  }
  const attach = (redis: ReturnType<typeof fakeRedis>): void => {
    setSharedSpotifySearchCache(new SharedCacheTier({ redis: () => redis as unknown as Redis }));
  };

  beforeEach(() => {
    clearSpotifySearchCache();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('serves a repeat from L1 with no Spotify request', async () => {
    const fetchMock = respond(ok(TRACK_PAGE));
    const first = await searchSpotifyBest('tum hi ho');
    expect(first?.name).toBe('Tum Hi Ho');
    expect(first?.track?.isrc).toBe('INT101300001');
    expect(searchCalls(fetchMock)).toBe(1);

    expect(await searchSpotifyBest('tum hi ho')).toEqual(first);
    expect(searchCalls(fetchMock)).toBe(1);
  });

  it('shares one entry across case and whitespace differences', async () => {
    const fetchMock = respond(ok(TRACK_PAGE));
    await searchSpotifyBest('  Tum  Hi Ho ');
    await searchSpotifyBest('tum hi ho');
    expect(searchCalls(fetchMock)).toBe(1);
    expect(normaliseSpotifySearchQuery('  Tum  Hi Ho ')).toBe('tum hi ho');
  });

  it('keeps variant words in the key', async () => {
    const fetchMock = respond(ok(TRACK_PAGE));
    await searchSpotifyBest('tum hi ho');
    await searchSpotifyBest('tum hi ho slowed');
    expect(searchCalls(fetchMock)).toBe(2);
  });

  it('writes a match to Redis and round-trips it from L2, track included', async () => {
    const redis = fakeRedis();
    attach(redis);
    const fetchMock = respond(ok(TRACK_PAGE));
    const first = await searchSpotifyBest('tum hi ho');
    expect(redis.set).toHaveBeenCalledTimes(1);
    const [key, payload] = redis.set.mock.calls[0] as unknown as [string, string];
    expect(key).toBe(sharedCacheKey('spotify-search', 'tum hi ho'));

    clearSpotifySearchCache();
    const second = fakeRedis(payload);
    attach(second);
    fetchMock.mockClear();
    expect(await searchSpotifyBest('Tum Hi Ho')).toEqual(first);
    expect(searchCalls(fetchMock)).toBe(0);
  });

  it('treats an invalid L2 payload as a miss', async () => {
    attach(fakeRedis(JSON.stringify({ expiresAt: Date.now() + 60_000, value: { kind: 'bogus' } })));
    const fetchMock = respond(ok(TRACK_PAGE));
    expect((await searchSpotifyBest('tum hi ho'))?.name).toBe('Tum Hi Ho');
    expect(searchCalls(fetchMock)).toBe(1);
  });

  it('never caches a failure', async () => {
    const redis = fakeRedis();
    attach(redis);
    let failing = true;
    const fetchMock = respond(() =>
      failing ? new Response('{}', { status: 503 }) : ok(TRACK_PAGE)(),
    );
    expect(await searchSpotifyBest('tum hi ho')).toBeNull();
    failing = false;
    expect((await searchSpotifyBest('tum hi ho'))?.name).toBe('Tum Hi Ho');
    expect(searchCalls(fetchMock)).toBe(2);
  });

  it('remembers "no match" in L1 only', async () => {
    const redis = fakeRedis();
    attach(redis);
    const fetchMock = respond(ok({}));
    expect(await searchSpotifyBest('zzzz qqqq')).toBeNull();
    expect(await searchSpotifyBest('zzzz qqqq')).toBeNull();
    expect(searchCalls(fetchMock)).toBe(1);
    expect(redis.set).not.toHaveBeenCalled();
  });

  it('shares one request between concurrent identical queries', async () => {
    const fetchMock = respond(ok(TRACK_PAGE));
    const [a, b] = await Promise.all([
      searchSpotifyBest('tum hi ho'),
      searchSpotifyBest('Tum hi ho'),
    ]);
    expect(a).toEqual(b);
    expect(searchCalls(fetchMock)).toBe(1);
  });
});
