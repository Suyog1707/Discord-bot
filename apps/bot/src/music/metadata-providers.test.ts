/**
 * Identifying a free-text query when Spotify could not.
 *
 * Only the ordering is under test here: Deezer's answer wins because it carries
 * an ISRC, but Apple is asked at the same time rather than after Deezer comes
 * back empty. The catalogues are stubbed at `fetch`, which is the one seam both
 * lookups share.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Redis } from '@discord-music/shared/redis';

import {
  clearMetadataCache,
  identifyCanonicalTrack,
  lookupAppleMusic,
  lookupDeezer,
  setSharedMetadataCache,
} from './metadata-providers.js';
import { SharedCacheTier, sharedCacheKey } from './shared-cache.js';

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

const DEEZER_HIT = {
  id: 1,
  title: 'Blinding Lights',
  duration: 200,
  artist: { name: 'The Weeknd' },
};
const APPLE_HIT = {
  trackId: 9,
  trackName: 'Blinding Lights',
  artistName: 'The Weeknd',
  trackTimeMillis: 200_000,
};

describe('identifyCanonicalTrack', () => {
  beforeEach(() => {
    clearMetadataCache();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('asks Apple while Deezer is still answering, and prefers Deezer', async () => {
    const requested: string[] = [];
    let releaseDeezer = (): void => undefined;
    const deezerGate = new Promise<void>((resolve) => {
      releaseDeezer = resolve;
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const url = new URL(String(input));
        requested.push(`${url.hostname}${url.pathname}`);
        if (url.hostname === 'api.deezer.com' && url.pathname === '/search') {
          await deezerGate;
          return json({ data: [DEEZER_HIT] });
        }
        if (url.hostname === 'api.deezer.com') return json({ ...DEEZER_HIT, isrc: 'USUM71900028' });
        if (url.hostname === 'itunes.apple.com') return json({ results: [APPLE_HIT] });
        return new Response('{}', { status: 404 });
      }),
    );

    const identifying = identifyCanonicalTrack('Blinding Lights The Weeknd');
    // Apple has been asked before Deezer's search has answered at all.
    await vi.waitFor(() => {
      expect(requested).toContain('itunes.apple.com/search');
    });
    releaseDeezer();

    const track = await identifying;
    expect(track?.provider).toBe('deezer');
    expect(track?.isrc).toBe('USUM71900028');
  });

  it('uses Apple as soon as Deezer comes back empty', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL) => {
        const url = new URL(String(input));
        if (url.hostname === 'api.deezer.com') return Promise.resolve(json({ data: [] }));
        if (url.hostname === 'itunes.apple.com') {
          return Promise.resolve(json({ results: [APPLE_HIT] }));
        }
        return Promise.resolve(new Response('{}', { status: 404 }));
      }),
    );

    const track = await identifyCanonicalTrack('Blinding Lights The Weeknd');

    expect(track?.provider).toBe('apple-music');
    expect(track?.title).toBe('Blinding Lights');
  });
});

describe('shared metadata cache', () => {
  const fakeRedis = (stored: string | null = null) => ({
    status: 'ready',
    get: vi.fn().mockResolvedValue(stored),
    set: vi.fn().mockResolvedValue('OK'),
  });
  const attach = (redis: ReturnType<typeof fakeRedis>): void => {
    setSharedMetadataCache(new SharedCacheTier({ redis: () => redis as unknown as Redis }));
  };

  beforeEach(() => {
    clearMetadataCache();
  });
  afterEach(() => {
    clearMetadataCache();
    vi.unstubAllGlobals();
  });

  it('writes a positive result to Redis and serves L1 afterwards', async () => {
    const redis = fakeRedis();
    attach(redis);
    const fetchMock = vi.fn(() => Promise.resolve(json({ results: [APPLE_HIT] })));
    vi.stubGlobal('fetch', fetchMock);

    const first = await lookupAppleMusic('Blinding Lights');
    await lookupAppleMusic('Blinding Lights');

    expect(first?.provider).toBe('apple-music');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(redis.get).toHaveBeenCalledTimes(1);
    expect(redis.set).toHaveBeenCalledTimes(1);
    const call = redis.set.mock.calls[0] as unknown as [string, string, string, number];
    expect(call[0]).toBe(sharedCacheKey('meta', 'apple:blinding lights'));
    expect(call[2]).toBe('PX');
  });

  it('takes an L2 hit without a network call and promotes it to L1', async () => {
    const track = {
      title: 'Blinding Lights',
      primaryArtist: 'The Weeknd',
      artists: ['The Weeknd'],
      album: null,
      durationMs: 200_000,
      isrc: null,
      releaseDate: null,
      provider: 'apple-music',
      providerId: null,
      url: null,
      artworkUrl: null,
    };
    const redis = fakeRedis(JSON.stringify({ expiresAt: Date.now() + 60_000, value: track }));
    attach(redis);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    expect((await lookupAppleMusic('Blinding Lights'))?.title).toBe('Blinding Lights');
    await lookupAppleMusic('Blinding Lights');

    expect(fetchMock).not.toHaveBeenCalled();
    expect(redis.get).toHaveBeenCalledTimes(1);
  });

  it('treats a malformed L2 value as a miss', async () => {
    const redis = fakeRedis(
      JSON.stringify({ expiresAt: Date.now() + 60_000, value: { title: 1 } }),
    );
    attach(redis);
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(json({ results: [APPLE_HIT] }))),
    );
    expect((await lookupAppleMusic('Blinding Lights'))?.provider).toBe('apple-music');
  });

  it('keeps null results out of Redis', async () => {
    const redis = fakeRedis();
    attach(redis);
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(json({ results: [] }))),
    );
    expect(await lookupAppleMusic('nothing at all')).toBeNull();
    expect(redis.set).not.toHaveBeenCalled();
  });
});

describe('shared metadata cache: Deezer split', () => {
  const redis = {
    status: 'ready',
    get: vi.fn().mockResolvedValue(null),
    set: vi.fn().mockResolvedValue('OK'),
  };

  beforeEach(() => {
    clearMetadataCache();
    redis.get.mockClear();
    redis.set.mockClear();
    setSharedMetadataCache(new SharedCacheTier({ redis: () => redis as unknown as Redis }));
  });
  afterEach(() => {
    clearMetadataCache();
    vi.unstubAllGlobals();
  });

  it('SETs a positive Deezer result', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL) => {
        const url = new URL(String(input));
        const body =
          url.pathname === '/search'
            ? { data: [DEEZER_HIT] }
            : { ...DEEZER_HIT, isrc: 'USUM71900028' };
        return Promise.resolve(json(body));
      }),
    );
    expect((await lookupDeezer('Blinding Lights'))?.isrc).toBe('USUM71900028');
    expect(redis.set).toHaveBeenCalledTimes(1);
    expect(redis.set.mock.calls[0]?.[0]).toBe(sharedCacheKey('meta', 'deezer:blinding lights'));
  });

  it('does not SET a null Deezer result', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.resolve(json({ data: [] }))),
    );
    expect(await lookupDeezer('nothing at all')).toBeNull();
    expect(redis.set).not.toHaveBeenCalled();
  });
});

describe('unrequested variants are not adopted as identity (Fix M)', () => {
  beforeEach(() => {
    clearMetadataCache();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const acousticOnly = (): void => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: string | URL) => {
        const url = new URL(String(input));
        if (url.hostname === 'api.deezer.com') {
          return Promise.resolve(
            json({
              data: [
                {
                  id: 5,
                  title: 'Pasoori (Acoustic)',
                  duration: 200,
                  artist: { name: 'Ali Sethi' },
                },
                {
                  id: 6,
                  title: 'Pasoori - Cover Version',
                  duration: 190,
                  artist: { name: 'Ali Sethi' },
                },
              ],
            }),
          );
        }
        return Promise.resolve(
          json({
            results: [
              {
                trackId: 7,
                trackName: 'Pasoori (Acoustic)',
                artistName: 'Ali Sethi',
                trackTimeMillis: 200_000,
              },
              {
                trackId: 8,
                trackName: 'Pasoori - SHNKR VIP Remix',
                artistName: 'Ali Sethi',
                trackTimeMillis: 180_000,
              },
            ],
          }),
        );
      }),
    );
  };

  it('returns null when only variants exist, so query-as-identity takes over', async () => {
    acousticOnly();
    expect(await identifyCanonicalTrack('Pasoori Ali Sethi')).toBeNull();
  });

  it('still identifies the variant when the query asked for it', async () => {
    acousticOnly();
    expect((await identifyCanonicalTrack('pasoori acoustic Ali Sethi'))?.title).toBe(
      'Pasoori (Acoustic)',
    );
  });
});
