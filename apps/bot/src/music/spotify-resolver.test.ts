import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { rankSpotifyResults } from '@discord-music/shared';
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
  searchSpotifyBestSettled,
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

describe('variant handling in the ranking', () => {
  // Spotify lists the variant first and more popular; both tie on text tier
  // for an artist-first query, so only the variant rule can separate them.
  const ACOUSTIC = track(
    'Pasoori (Acoustic)',
    ['Ali Sethi', 'Shae Gill', 'Noah Georgeson'],
    90,
    'ac',
  );
  const ORIGINAL = track('Pasoori', ['Ali Sethi', 'Shae Gill'], 70, 'orig');
  const page: SpotifySearchPage = { tracks: { items: [ACOUSTIC, ORIGINAL] } };

  it('prefers the original recording when no variant was asked for', () => {
    expect(pickBestSpotifyResult('Ali Sethi Pasoori', page)?.url).toBe(url('track', 'orig'));
    expect(pickBestSpotifyResult('Pasoori Ali Sethi', page)?.url).toBe(url('track', 'orig'));
  });

  it('honours a requested variant', () => {
    expect(pickBestSpotifyResult('pasoori acoustic', page)?.url).toBe(url('track', 'ac'));
    expect(pickBestSpotifyResult('Ali Sethi Pasoori acoustic', page)?.url).toBe(url('track', 'ac'));
  });

  it.each([
    ['Song (Live)', 'live'],
    ['Song - Remix', 'remix'],
  ])('demotes %s unless it was requested', (title, word) => {
    const variantPage: SpotifySearchPage = {
      tracks: {
        items: [
          track(title, ['Ali Sethi', 'Other'], 90, 'v'),
          track('Song', ['Ali Sethi'], 70, 'o'),
        ],
      },
    };
    expect(pickBestSpotifyResult('Ali Sethi Song', variantPage)?.url).toBe(url('track', 'o'));
    expect(pickBestSpotifyResult(`Ali Sethi Song ${word}`, variantPage)?.url).toBe(
      url('track', 'v'),
    );
  });

  it('still returns a variant when it is the only credible match', () => {
    const only: SpotifySearchPage = { tracks: { items: [ACOUSTIC] } };
    expect(pickBestSpotifyResult('Ali Sethi Pasoori', only)?.url).toBe(url('track', 'ac'));
  });

  // The rule reorders versions of one song only; it must never lift another
  // song or a playlist above the variant, so these keep HEAD's picks.
  it.each([
    [
      'Pasoori',
      {
        tracks: {
          items: [
            track('Pasoori (Acoustic)', ['Ali Sethi'], 90, 'ac'),
            track('Pasoori Nu', ['Arijit Singh'], 60, 'nu'),
          ],
        },
      },
      'ac',
    ],
    [
      'Pasoori Ali Sethi',
      {
        tracks: { items: [track('Pasoori (Acoustic)', ['Ali Sethi', 'Shae Gill'], 60, 'ac')] },
        playlists: { items: [playlist('Pasoori Ali Sethi Shae Gill', 'pl')] },
      },
      'ac',
    ],
    [
      'pasoori',
      {
        tracks: { items: [track('Pasoori (Acoustic)', ['Ali Sethi'], 60, 'ac')] },
        playlists: { items: [playlist('Pasoori Hits', 'pl')] },
      },
      'ac',
    ],
    [
      'hotel california eagles',
      {
        tracks: {
          items: [
            track('Hotel California - Live 1994', ['Eagles'], 60, 'live'),
            track('California Hotel', ['Somebody'], 90, 'other'),
          ],
        },
      },
      'live',
    ],
  ] as const)('does not lift another song over a variant: %s', (query, input, expected) => {
    expect(pickBestSpotifyResult(query, input as SpotifySearchPage)?.url).toBe(
      url('track', expected),
    );
  });

  it.each([
    [
      'Ali Sethi Noah Georgeson Pasoori',
      {
        tracks: {
          items: [
            track('Pasoori (Acoustic)', ['Ali Sethi', 'Shae Gill', 'Noah Georgeson'], 90, 'ac'),
            track('Pasoori', ['Ali Sethi', 'Shae Gill'], 70, 'orig'),
            track('Pasoori Noah', ['Georgeson Ali Sethi'], 50, 'noah'),
          ],
        },
      },
      'ac',
    ],
    [
      'Titanium David Guetta Alesso',
      {
        tracks: {
          items: [
            track('Titanium (Alesso Remix)', ['David Guetta', 'Sia', 'Alesso'], 60, 'remix'),
            track('Titanium', ['David Guetta', 'Sia'], 90, 'orig'),
          ],
        },
      },
      'remix',
    ],
    [
      'Ali Sethi Pasoori',
      {
        tracks: {
          items: [
            track('Pasoori (Acoustic)', ['Ali Sethi', 'Shae Gill', 'Noah Georgeson'], 90, 'ac'),
            track('Pasoori', ['Ali Sethi', 'Shae Gill'], 70, 'orig'),
            track('Pasoori', ['Ali Sethi Tribute Band'], 80, 'tribute'),
          ],
        },
      },
      'orig',
    ],
    [
      'Ali Sethi Pasoori',
      {
        tracks: {
          items: [
            track('Pasoori (Acoustic)', ['Ali Sethi', 'Shae Gill', 'Noah Georgeson'], 90, 'ac'),
            track('Pasoori', ['Ali Sethi', 'Shae Gill'], 70, 'orig'),
            track('Pasoori Remake', ['Ali Sethi Fans'], 80, 'remake'),
          ],
        },
      },
      'orig',
    ],
    [
      'Ali Pasoori',
      {
        tracks: {
          items: [
            track('Pasoori (Acoustic)', ['Ali Sethi'], 90, 'ac'),
            track('Pasoori', ['Ali Zafar'], 10, 'zafar'),
          ],
        },
      },
      'ac',
    ],
  ] as const)(
    'only caps a variant against its own tier and artist: %s',
    (query, input, expected) => {
      expect(pickBestSpotifyResult(query, input as SpotifySearchPage)?.url).toBe(
        url('track', expected),
      );
    },
  );

  it('puts the original in the variant slot without passing a hit just above it', async () => {
    const { rankSpotifyResults } = await import('./spotify-resolver.js');
    const input: SpotifySearchPage = {
      tracks: {
        items: [
          track('Pasoori (Acoustic)', ['Ali Sethi', 'Shae Gill', 'Noah Georgeson'], 90, 'ac'),
          track('Pasoori', ['Ali Sethi', 'Shae Gill'], 10, 'orig'),
          track('Pasoori Remake', ['Ali Sethi Fans'], 91, 'remake'),
        ],
      },
    };
    const ranked = rankSpotifyResults('Ali Sethi Pasoori', input).map((hit) => hit.url);
    expect(ranked[0]).toBe(url('track', 'remake'));
    expect(ranked.indexOf(url('track', 'orig'))).toBeLessThan(ranked.indexOf(url('track', 'ac')));
  });

  it('treats a synonym request as asking for a version and skips the rule', () => {
    expect(pickBestSpotifyResult('pasoori unplugged ali sethi', page)?.url).toBe(
      url('track', 'ac'),
    );
  });

  it('keeps autocomplete order consistent with the pick', async () => {
    const { rankSpotifyResults } = await import('./spotify-resolver.js');
    const ranked = rankSpotifyResults('Ali Sethi Pasoori', page);
    expect(ranked.map((hit) => hit.url)).toEqual([url('track', 'orig'), url('track', 'ac')]);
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
    expect(key).toBe(sharedCacheKey('spotify-search-v4', 'tum hi ho'));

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

  it('looks up the original when the first page only has the unrequested variant', async () => {
    const full = (name: string, artists: string[], id: string) => ({
      ...track(name, artists, 80, id),
      id,
      duration_ms: 200_000,
      album: { name: 'A', images: [] },
      external_ids: {},
    });
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const target =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (target.includes('/api/token')) {
        return Promise.resolve(
          new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 }),
        );
      }
      // Only the title-filtered lookup surfaces the original.
      const items = target.includes(encodeURIComponent('track:Pasoori'))
        ? [full('Pasoori', ['Ali Sethi', 'Shae Gill'], 'orig')]
        : [full('Pasoori (Acoustic)', ['Ali Sethi', 'Shae Gill'], 'ac')];
      return Promise.resolve(new Response(JSON.stringify({ tracks: { items } }), { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const hit = await searchSpotifyBest('Pasoori Ali Sethi');
    expect(hit?.name).toBe('Pasoori');
    expect(searchCalls(fetchMock)).toBe(2);

    // A requested variant needs no second look.
    const before = searchCalls(fetchMock);
    clearSpotifySearchCache();
    expect((await searchSpotifyBest('Pasoori acoustic'))?.name).toBe('Pasoori (Acoustic)');
    expect(searchCalls(fetchMock) - before).toBe(1);
  });

  it('ignores an entry cached under the old spotify-search kind', async () => {
    const stale = JSON.stringify({
      expiresAt: Date.now() + 60_000,
      value: { kind: 'track', url: url('track', 'stale'), name: 'Pasoori (Acoustic)', artist: 'x' },
    });
    const redis = {
      status: 'ready',
      get: vi.fn((key: string) => Promise.resolve(key.includes(':spotify-search:') ? stale : null)),
      set: vi.fn(() => Promise.resolve('OK')),
    };
    setSharedSpotifySearchCache(new SharedCacheTier({ redis: () => redis as unknown as Redis }));
    const fetchMock = respond(ok(TRACK_PAGE));
    expect((await searchSpotifyBest('tum hi ho'))?.name).toBe('Tum Hi Ho');
    expect(searchCalls(fetchMock)).toBe(1);
    expect(redis.get.mock.calls.every(([k]) => !k.includes(':spotify-search:'))).toBe(true);
  });

  // 23607a1 wrote spotify-search-v2 entries holding "Pasoori (Acoustic)" for
  // 6 h; the v3 kind must never read them.
  it('ignores an entry cached under spotify-search-v2', async () => {
    const stale = JSON.stringify({
      expiresAt: Date.now() + 60_000,
      value: { kind: 'track', url: url('track', 'stale'), name: 'Pasoori (Acoustic)', artist: 'x' },
    });
    const redis = {
      status: 'ready',
      get: vi.fn((key: string) =>
        Promise.resolve(key.includes(':spotify-search-v2:') ? stale : null),
      ),
      set: vi.fn(() => Promise.resolve('OK')),
    };
    setSharedSpotifySearchCache(new SharedCacheTier({ redis: () => redis as unknown as Redis }));
    const fetchMock = respond(ok(PASOORI_PAGE_ONLY_ACOUSTIC));
    expect(await searchSpotifyBest('Pasoori Ali Sethi')).toBeNull();
    expect(searchCalls(fetchMock)).toBe(2);
    expect(redis.get.mock.calls.every(([k]) => !k.includes(':spotify-search-v2:'))).toBe(true);
  });

  it('answers null for a variant-only artist query and shares the refusal for 30 minutes', async () => {
    const redis = fakeRedis();
    attach(redis);
    const fetchMock = respond(ok(PASOORI_PAGE_ONLY_ACOUSTIC));
    expect(await searchSpotifyBest('Pasoori Ali Sethi')).toBeNull();
    expect(searchCalls(fetchMock)).toBe(2);
    // The refusal goes to its own kind, never into the v4 match kind.
    expect(redis.set).toHaveBeenCalledTimes(1);
    const [refusalKey, , mode, ttl] = redis.set.mock.calls[0] as unknown as [
      string,
      string,
      string,
      number,
    ];
    expect(refusalKey).toContain(':spotify-refusal-v1:pasoori ali sethi');
    expect(mode).toBe('PX');
    expect(ttl).toBe(30 * 60 * 1000);
    expect(await searchSpotifyBest('pasoori  ali sethi')).toBeNull();
    expect(searchCalls(fetchMock)).toBe(2);
    // After the 30 minutes (L1 and the Redis envelope alike) it is asked again.
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 31 * 60 * 1000);
    expect(await searchSpotifyBest('Pasoori Ali Sethi')).toBeNull();
    vi.useRealTimers();
    expect(searchCalls(fetchMock)).toBe(4);
  });

  it('serves a refusal written by another process with zero Spotify requests', async () => {
    const store = new Map<string, string>();
    const shared = {
      status: 'ready',
      get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
      set: vi.fn((key: string, value: string) => {
        store.set(key, value);
        return Promise.resolve('OK');
      }),
    };
    attach(shared);
    const first = respond(ok(PASOORI_PAGE_ONLY_ACOUSTIC));
    expect(await searchSpotifyBest('Pasoori Ali Sethi')).toBeNull();
    expect(searchCalls(first)).toBe(2);

    // A second bot: empty memory, same Redis.
    clearSpotifySearchCache();
    attach(shared);
    const second = respond(ok(PASOORI_PAGE_ONLY_ACOUSTIC));
    expect(await searchSpotifyBest('pasoori ali sethi')).toBeNull();
    expect(searchCalls(second)).toBe(0);
  });

  it('treats a plain no-match as unsettled, from the request and from L1', async () => {
    respond(ok({}));
    expect(await searchSpotifyBestSettled('zzzz qqqq')).toEqual({ match: null, settled: false });
    expect(await searchSpotifyBestSettled('zzzz qqqq')).toEqual({ match: null, settled: false });
  });

  it('reports settledness: refusal settled, provisional and failed not', async () => {
    respond(ok(PASOORI_PAGE_ONLY_ACOUSTIC));
    expect(await searchSpotifyBestSettled('Pasoori Ali Sethi')).toEqual({
      match: null,
      settled: true,
    });
    // Served again from L1, still settled.
    expect((await searchSpotifyBestSettled('Pasoori Ali Sethi')).settled).toBe(true);

    clearSpotifySearchCache();
    variantOnlyFetch('fail');
    const provisional = await searchSpotifyBestSettled('Song Tyler');
    expect(provisional).toEqual({ match: null, settled: false });
    // The provisional answer is remembered in L1 and must stay unsettled there.
    expect((await searchSpotifyBestSettled('Song Tyler')).settled).toBe(false);

    clearSpotifySearchCache();
    respond(() => new Response('{}', { status: 503 }));
    expect(await searchSpotifyBestSettled('anything')).toEqual({ match: null, settled: false });
  });

  it('ignores a malformed refusal marker', async () => {
    const bad = JSON.stringify({ expiresAt: Date.now() + 60_000, value: { refused: 'yes' } });
    const redis = {
      status: 'ready',
      get: vi.fn((key: string) =>
        Promise.resolve(key.includes(':spotify-refusal-v1:') ? bad : null),
      ),
      set: vi.fn(() => Promise.resolve('OK')),
    };
    attach(redis);
    const fetchMock = respond(ok(PASOORI_PAGE_ONLY_ACOUSTIC));
    expect(await searchSpotifyBest('Pasoori Ali Sethi')).toBeNull();
    expect(searchCalls(fetchMock)).toBe(2);
  });

  const variantOnlyFetch = (original: 'ok' | 'fail' | 'same-title') => {
    const full = (name: string, id: string) => ({
      ...track(name, ['Tyler, The Creator'.split(',')[0] ?? ''], 80, id),
      id,
      duration_ms: 200_000,
      album: { name: 'A', images: [] },
      external_ids: {},
    });
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const target =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (target.includes('/api/token')) {
        return Promise.resolve(
          new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 }),
        );
      }
      if (target.includes(encodeURIComponent('track:'))) {
        return Promise.resolve(
          original === 'fail'
            ? new Response('{}', { status: 503 })
            : new Response(JSON.stringify({ tracks: { items: [full('Song', 'orig')] } }), {
                status: 200,
              }),
        );
      }
      const name = original === 'same-title' ? 'Live Forever' : 'Song (Acoustic)';
      return Promise.resolve(
        new Response(JSON.stringify({ tracks: { items: [full(name, 'v')] } }), { status: 200 }),
      );
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };

  it('does not look again when the marker is part of the real title', async () => {
    const fetchMock = variantOnlyFetch('same-title');
    expect((await searchSpotifyBest('Live Forever Tyler'))?.name).toBe('Live Forever');
    expect(searchCalls(fetchMock)).toBe(1);
  });

  it('skips the original lookup when any version was requested', async () => {
    const fetchMock = variantOnlyFetch('ok');
    expect((await searchSpotifyBest('Song unplugged Tyler'))?.name).toBe('Song (Acoustic)');
    expect(searchCalls(fetchMock)).toBe(1);
  });

  it('keeps an unconfirmed variant out of Redis when the lookup fails', async () => {
    const redis = fakeRedis();
    attach(redis);
    const fetchMock = variantOnlyFetch('fail');
    // An artist-named query never adopts the unconfirmed variant (Fix M).
    expect(await searchSpotifyBest('Song Tyler')).toBeNull();
    expect(searchCalls(fetchMock)).toBe(2);
    // Neither the variant nor its refusal is shared: the lookup that would
    // have confirmed it failed, so the refusal is unconfirmed too.
    expect(redis.set).not.toHaveBeenCalled();
  });
});

/**
 * Real Spotify data (market IN, client credentials) for "Pasoori Ali Sethi",
 * 2026-12-02. `popularity` is absent from every item: Spotify stopped sending
 * it. The Coke Studio original by Ali Sethi and Shae Gill is not in this
 * catalogue.
 */
const fixtureTrack = (name: string, artists: readonly string[], id: string) => ({
  name,
  artists: artists.map((entry) => ({ name: entry })),
  external_urls: { spotify: url('track', id) },
});

const PASOORI_PAGE: SpotifySearchPage = {
  tracks: {
    items: [
      fixtureTrack('Pasoori', ['All India Permit'], 'permit'),
      fixtureTrack('Pasoori (Acoustic)', ['Ali Sethi', 'Shae Gill', 'Noah Georgeson'], 'ac'),
      fixtureTrack('Pasoori Nu (From "Satyaprem Ki Katha")', ['Arijit Singh', 'Tulsi Kumar'], 'nu'),
      fixtureTrack('Pasoori - Cover Version', ['Yash Tiwari'], 'cover'),
      fixtureTrack('Pasoori (Lofi) [Instrumental Version]', ['Backing Business'], 'inst'),
      fixtureTrack('Pasoori - SHNKR VIP Remix', ['SHNKR'], 'vip'),
      fixtureTrack('Chan Kithan', ['Ali Sethi'], 'chan'),
    ],
  },
  albums: {
    items: [
      {
        name: 'Pasoori (Acoustic)',
        artists: [{ name: 'Ali Sethi' }],
        album_type: 'single',
        external_urls: { spotify: url('album', 'ac-album') },
      },
    ],
  },
};

/** The `track:Pasoori artist:Ali Sethi` lookup: only the acoustic. */
const PASOORI_PAGE_ONLY_ACOUSTIC = {
  tracks: {
    items: [
      {
        ...fixtureTrack('Pasoori (Acoustic)', ['Ali Sethi', 'Shae Gill', 'Noah Georgeson'], 'ac'),
        id: 'ac',
        duration_ms: 200_000,
        album: { name: 'Pasoori (Acoustic)', images: [] },
        external_ids: {},
      },
    ],
  },
};

describe('Fix M: no Spotify identity for a variant-only artist query', () => {
  beforeEach(() => {
    clearSpotifySearchCache();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const pasooriFetch = () => {
    const fetchMock = vi.fn((input: string | URL | Request) => {
      const target =
        typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (target.includes('/api/token')) {
        return Promise.resolve(
          new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), { status: 200 }),
        );
      }
      const body = target.includes(encodeURIComponent('track:'))
        ? PASOORI_PAGE_ONLY_ACOUSTIC
        : PASOORI_PAGE;
      return Promise.resolve(new Response(JSON.stringify(body), { status: 200 }));
    });
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };

  it('does not score the other artist\'s plain "Pasoori" for the queried artist', () => {
    const urls = (query: string): string[] =>
      rankSpotifyResults(query, PASOORI_PAGE).map((hit) => hit.url);
    expect(urls('Pasoori Ali Sethi')).not.toContain(url('track', 'permit'));
    expect(urls('Pasoori Ali Sethi')[0]).toBe(url('track', 'ac'));
  });

  it.each(['Pasoori Ali Sethi', 'Ali Sethi Pasoori', '  pasoori   ALI sethi '])(
    'answers null for %j so the caller falls through',
    async (query) => {
      const fetchMock = pasooriFetch();
      expect(await searchSpotifyBest(query)).toBeNull();
      expect(fetchMock.mock.calls.filter(([u]) => (u as string).includes('/search'))).toHaveLength(
        2,
      );
    },
  );

  it('still honours an explicit request for the acoustic version', async () => {
    pasooriFetch();
    expect((await searchSpotifyBest('pasoori acoustic'))?.name).toBe('Pasoori (Acoustic)');
    clearSpotifySearchCache();
    expect((await searchSpotifyBest('Ali Sethi Pasoori acoustic'))?.name).toBe(
      'Pasoori (Acoustic)',
    );
  });

  // No artist in the query: nothing to hold the recording against, so the
  // best available answer stands, exactly as in 23607a1.
  it('keeps a variant for a title-only query when it is the only credible hit', async () => {
    const only = { tracks: { items: [PASOORI_PAGE_ONLY_ACOUSTIC.tracks.items[0]] } };
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) =>
        Promise.resolve(
          (input as string).includes('/api/token')
            ? new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
                status: 200,
              })
            : new Response(JSON.stringify(only), { status: 200 }),
        ),
      ),
    );
    expect((await searchSpotifyBest('Pasoori'))?.name).toBe('Pasoori (Acoustic)');
  });
});

describe('Fix N: the original is adopted under its real catalogue title', () => {
  beforeEach(() => {
    clearSpotifySearchCache();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const full = (name: string, artists: readonly string[], id: string) => ({
    ...fixtureTrack(name, artists, id),
    id,
    duration_ms: 200_000,
    album: { name: 'A', images: [] },
    external_ids: {},
  });

  /** First page `first`, and the `track:` lookup answering `lookup`. */
  const stubPages = (first: readonly unknown[], lookup: readonly unknown[]) => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL | Request) => {
        const target =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (target.includes('/api/token')) {
          return Promise.resolve(
            new Response(JSON.stringify({ access_token: 'tok', expires_in: 3600 }), {
              status: 200,
            }),
          );
        }
        const items = target.includes(encodeURIComponent('track:')) ? lookup : first;
        return Promise.resolve(
          new Response(JSON.stringify({ tracks: { items } }), { status: 200 }),
        );
      }),
    );
  };

  it('adopts "Titanium (feat. Sia)" when only the Alesso remix is on the first page', async () => {
    stubPages(
      [full('Titanium - Alesso Remix', ['David Guetta', 'Sia', 'Alesso'], 'remix')],
      [full('Titanium (feat. Sia)', ['David Guetta', 'Sia'], 'orig')],
    );
    expect((await searchSpotifyBest('Titanium David Guetta Alesso'))?.name).toBe(
      'Titanium (feat. Sia)',
    );
  });

  it('adopts the remaster when only the live recording is on the first page', async () => {
    stubPages(
      [full('Hotel California - Live 1994', ['Eagles'], 'live')],
      [full('Hotel California - 2013 Remaster', ['Eagles'], 'orig')],
    );
    expect((await searchSpotifyBest('Hotel California Eagles'))?.name).toBe(
      'Hotel California - 2013 Remaster',
    );
  });

  it('does not adopt a different song that shares the words', async () => {
    stubPages(
      [full('Titanium - Alesso Remix', ['David Guetta', 'Sia', 'Alesso'], 'remix')],
      [full('Titanium Heart', ['David Guetta'], 'heart')],
    );
    expect(await searchSpotifyBest('Titanium David Guetta Alesso')).toBeNull();
  });

  it('does not adopt a lookup hit that is itself a variant', async () => {
    stubPages(
      [full('Titanium - Alesso Remix', ['David Guetta', 'Sia', 'Alesso'], 'remix')],
      [full('Titanium (feat. Sia) [Live]', ['David Guetta'], 'live')],
    );
    expect(await searchSpotifyBest('Titanium David Guetta Alesso')).toBeNull();
  });

  it('still answers null for the Pasoori page', async () => {
    stubPages(PASOORI_PAGE.tracks?.items ?? [], PASOORI_PAGE_ONLY_ACOUSTIC.tracks.items);
    expect(await searchSpotifyBest('Pasoori Ali Sethi')).toBeNull();
  });

  it('raises a "(feat. X)" original above its remix sibling on the same page', () => {
    const page: SpotifySearchPage = {
      tracks: {
        items: [
          track('Titanium - Alesso Remix', ['David Guetta', 'Alesso'], 90, 'remix'),
          track('Titanium (feat. Sia)', ['David Guetta', 'Sia'], 50, 'orig'),
        ],
      },
    };
    expect(pickBestSpotifyResult('Titanium David Guetta', page)?.url).toBe(url('track', 'orig'));
  });
});

describe('popularity absent from Spotify items', () => {
  const bare = (name: string, artists: readonly string[], id: string) =>
    fixtureTrack(name, artists, id);

  it('scores finitely and keeps Spotify order among ties', () => {
    const page: SpotifySearchPage = {
      tracks: {
        items: [
          bare('Believer', ['A'], 'a'),
          bare('Believer', ['B'], 'b'),
          bare('Believer', ['C'], 'c'),
        ],
      },
      artists: { items: [{ name: 'Believer', external_urls: { spotify: url('artist', 'x') } }] },
    };
    const first = rankSpotifyResults('Believer', page).map((hit) => hit.url);
    // The exact artist's kind bonus leads; the tied tracks keep Spotify's order.
    expect(first).toEqual([
      url('artist', 'x'),
      url('track', 'a'),
      url('track', 'b'),
      url('track', 'c'),
    ]);
    expect(rankSpotifyResults('Believer', page).map((hit) => hit.url)).toEqual(first);
  });

  it('ignores a non-numeric popularity instead of producing NaN', () => {
    const page = {
      tracks: {
        items: [
          { ...bare('Believer', ['A'], 'a'), popularity: Number.NaN },
          { ...bare('Believer', ['B'], 'b'), popularity: 80 },
        ],
      },
    } as SpotifySearchPage;
    expect(rankSpotifyResults('Believer', page).map((hit) => hit.url)[0]).toBe(url('track', 'b'));
  });
});
