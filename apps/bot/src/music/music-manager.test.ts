import type { Client } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { canonicalTrack } from './canonical-track.js';
import type * as PlatformLinksModule from './platform-links.js';
import type { SpotifySearchMatch, SpotifyTrackMeta } from './spotify-resolver.js';
import type { QueuedTrack } from './track.js';

/**
 * `MusicManager` is constructed here against fakes at its three edges — the
 * Lavalink node (a fake `shoukaku`), the Spotify catalogue and the other
 * metadata providers — while the resolver, matcher, settings and search cache
 * are the real ones. What these tests pin is the ordering of `resolve`:
 * a typed query must start its first playback search before the Spotify lookup
 * has answered, and every other input shape must not.
 */
const mocks = vi.hoisted(() => ({
  searchSpotifyBest: vi.fn<(query: string) => Promise<unknown>>(),
  identifyCanonicalTrack: vi.fn<(query: string) => Promise<unknown>>(),
  nodeResolve: vi.fn<(query: string) => Promise<unknown>>(),
  getIdealNode: vi.fn<() => unknown>(),
  /** What the settled wrappers report; tests flip these to model an outage. */
  spotifySettled: true,
  identifySettled: true,
  linksImpl: undefined as undefined | ((...args: unknown[]) => Promise<unknown>),
}));

vi.mock('shoukaku', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  class FakeShoukaku {
    readonly nodes = new Map<string, unknown>();
    getIdealNode = mocks.getIdealNode;
    on(): this {
      return this;
    }
  }
  return {
    ...actual,
    Shoukaku: FakeShoukaku,
    Connectors: {
      DiscordJS: class FakeConnector {
        readonly fake = true;
      },
    },
  };
});

vi.mock('./spotify-resolver.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    searchSpotifyBest: mocks.searchSpotifyBest,
    searchSpotifyBestSettled: async (query: string) => ({
      match: await mocks.searchSpotifyBest(query),
      settled: mocks.spotifySettled,
    }),
  };
});

vi.mock('./platform-links.js', async (importOriginal) => {
  const actual = await importOriginal<typeof PlatformLinksModule>();
  return {
    ...actual,
    resolvePlatformLinks: ((...args: Parameters<typeof actual.resolvePlatformLinks>) =>
      mocks.linksImpl === undefined
        ? actual.resolvePlatformLinks(...args)
        : mocks.linksImpl(...args)) as typeof actual.resolvePlatformLinks,
  };
});

vi.mock('./metadata-providers.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    identifyCanonicalTrack: mocks.identifyCanonicalTrack,
    identifyCanonicalTrackSettled: async (query: string) => {
      // The real function never rejects: an error is an unsettled null.
      try {
        return { track: await mocks.identifyCanonicalTrack(query), settled: mocks.identifySettled };
      } catch {
        return { track: null, settled: false };
      }
    },
  };
});

vi.mock('../config/env.js', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getEnv: () => ({
      LOG_LEVEL: 'fatal',
      PLAYBACK_PROVIDER_ORDER: 'youtube',
      SOUNDCLOUD_ENABLED: false,
      SPOTIFY_RESOLVE_CONCURRENCY: 3,
    }),
  };
});

const { MusicManager, pendingFromSpotify, resolutionAdapter } = await import('./music-manager.js');
const { SharedCacheTier, sharedCacheKey } = await import('./shared-cache.js');
const { resetResolutionSettings } = await import('./resolution-settings.js');
const { resetPlatformLinksCache } = await import('./platform-links.js');

const requestedBy = { id: 'u1', name: 'tester' };

const spotifyTrack: SpotifyTrackMeta = {
  title: 'Blinding Lights',
  artist: 'The Weeknd',
  durationMs: 200_000,
  artworkUrl: null,
  isrc: 'USUM71900028',
  album: 'After Hours',
  spotifyId: 'abc',
  spotifyUrl: 'https://open.spotify.com/track/abc',
};

function lavalinkTrack(title: string, author: string, identifier: string): unknown {
  return {
    encoded: `enc-${identifier}`,
    pluginInfo: {},
    info: {
      identifier,
      isSeekable: true,
      author,
      length: 200_000,
      isStream: false,
      position: 0,
      title,
      uri: `https://youtube.com/watch?v=${identifier}`,
      sourceName: 'youtube',
      artworkUrl: null,
      isrc: null,
    },
  };
}

function searchResponse(...tracks: unknown[]): unknown {
  return { loadType: 'search', data: tracks };
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => undefined;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

function makeManager(): InstanceType<typeof MusicManager> {
  return new MusicManager({
    client: {} as Client,
    node: { name: 'main', url: 'localhost:2333', auth: 'x', secure: false },
    store: {} as never,
    guilds: {} as never,
    spotify: {} as never,
  });
}

const goodUpload = lavalinkTrack('Blinding Lights (Official Audio)', 'The Weeknd - Topic', 'good');

afterEach(() => {
  vi.restoreAllMocks();
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.linksImpl = undefined;
  mocks.spotifySettled = true;
  mocks.identifySettled = true;
  resetResolutionSettings();
  mocks.getIdealNode.mockReturnValue({ rest: { resolve: mocks.nodeResolve } });
  mocks.nodeResolve.mockResolvedValue(searchResponse(goodUpload));
  mocks.identifyCanonicalTrack.mockResolvedValue(null);
});

describe('MusicManager.resolve speculative search', () => {
  it('starts the first provider search before Spotify has answered', async () => {
    const spotify = deferred<SpotifySearchMatch | null>();
    mocks.searchSpotifyBest.mockReturnValue(spotify.promise);

    const pending = makeManager().resolve('blinding lights the weeknd', requestedBy);
    // Let any synchronous / microtask work run; Spotify is still unresolved.
    await Promise.resolve();

    expect(mocks.searchSpotifyBest).toHaveBeenCalledTimes(1);
    expect(mocks.nodeResolve).toHaveBeenCalledTimes(1);
    expect(mocks.nodeResolve).toHaveBeenCalledWith('ytsearch:blinding lights the weeknd');

    spotify.resolve({
      kind: 'track',
      url: spotifyTrack.spotifyUrl ?? '',
      name: spotifyTrack.title,
      artist: spotifyTrack.artist,
      track: spotifyTrack,
    });
    const result = await pending;

    // The seed was confident for the identified track, so no second search ran.
    expect(result.tracks).toHaveLength(1);
    expect(result.tracks[0]?.title).toBe('Blinding Lights');
    expect(mocks.nodeResolve).toHaveBeenCalledTimes(1);
  });

  it('runs the plan when the raw-query result is a confident official music video', async () => {
    const video = lavalinkTrack('Blinding Lights (Official Music Video)', 'TheWeekndVEVO', 'video');
    // The raw text finds the video; the plan's own queries find the clean upload.
    mocks.nodeResolve.mockImplementation((query) =>
      Promise.resolve(
        query === 'ytsearch:blinding lights the weeknd'
          ? searchResponse(video)
          : searchResponse(goodUpload),
      ),
    );
    mocks.searchSpotifyBest.mockResolvedValue({
      kind: 'track',
      url: spotifyTrack.spotifyUrl ?? '',
      name: spotifyTrack.title,
      artist: spotifyTrack.artist,
      track: spotifyTrack,
    });

    const result = await makeManager().resolve('blinding lights the weeknd', requestedBy);

    const queries = mocks.nodeResolve.mock.calls.map(([query]) => query);
    expect(queries).toContain(`ytsearch:${spotifyTrack.isrc ?? ''}`);
    expect(result.tracks[0]?.uri).toBe(spotifyTrack.spotifyUrl);
    // The clean upload was played, not the video the seed found.
    expect(result.tracks[0]?.identifier).toBe('good');
  });

  it('survives a failing speculative search', async () => {
    mocks.nodeResolve.mockRejectedValueOnce(new Error('lavalink down'));
    mocks.searchSpotifyBest.mockResolvedValue({
      kind: 'track',
      url: spotifyTrack.spotifyUrl ?? '',
      name: spotifyTrack.title,
      artist: spotifyTrack.artist,
      track: spotifyTrack,
    });
    mocks.nodeResolve.mockResolvedValue(searchResponse(goodUpload));

    const result = await makeManager().resolve('blinding lights the weeknd', requestedBy);

    // The plan ran its own searches and found the track as if no seed existed.
    expect(result.tracks[0]?.title).toBe('Blinding Lights');
    expect(mocks.nodeResolve.mock.calls.length).toBeGreaterThan(1);
  });

  it('seeds the query-as-identity fallback when Spotify has no match', async () => {
    mocks.searchSpotifyBest.mockResolvedValue(null);
    mocks.nodeResolve.mockResolvedValue(searchResponse());
    // The raw-text search ran speculatively and is reused by the fallback's
    // plan through the search cache; the outcome (a miss) is not the point.
    await makeManager()
      .resolve('some album', requestedBy)
      .catch(() => undefined);
    // Exactly once: the fallback's plan reuses the speculative search (through
    // the seed or the search cache) instead of asking Lavalink the same thing again.
    const raw = mocks.nodeResolve.mock.calls.filter(([query]) => query === 'ytsearch:some album');
    expect(raw).toHaveLength(1);
  });

  // Fix M: Spotify refuses the variant-only answer (null), no catalogue
  // identifies it, and the query itself becomes the identity.
  it('plays the original upload when Spotify has only an unrequested variant', async () => {
    mocks.searchSpotifyBest.mockResolvedValue(null);
    mocks.nodeResolve.mockResolvedValue(
      searchResponse(
        lavalinkTrack('Pasoori (Acoustic)', 'Ali Sethi - Topic', 'acoustic'),
        lavalinkTrack('Pasoori - Cover Version', 'Some Singer', 'cover'),
        lavalinkTrack('Pasoori | Ali Sethi x Shae Gill | Coke Studio', 'Coke Studio', 'orig'),
      ),
    );

    const result = await makeManager().resolve('Pasoori Ali Sethi', requestedBy);

    expect(result.tracks[0]?.title).toBe('Pasoori | Ali Sethi x Shae Gill | Coke Studio');
  });

  it('does not seed a Spotify collection hit', async () => {
    mocks.searchSpotifyBest.mockResolvedValue({
      kind: 'album',
      url: 'https://open.spotify.com/album/xyz',
      name: 'After Hours',
      artist: 'The Weeknd',
    });
    const spotifyModule = await import('./spotify-resolver.js');
    vi.spyOn(spotifyModule, 'resolveSpotifyUrl').mockResolvedValue({
      tracks: [spotifyTrack],
      collectionName: 'After Hours',
    });

    await makeManager().resolve('after hours', requestedBy);

    // The raw-text search returns a confident upload for the album's track. Had
    // it been used as that track's seed, no further query would have run; the
    // plan's own ISRC query running proves the collection got no seed.
    const queries = mocks.nodeResolve.mock.calls.map(([query]) => query);
    expect(queries).toContain('ytsearch:after hours');
    expect(queries).toContain(`ytsearch:${spotifyTrack.isrc ?? ''}`);
  });

  it('hands the seed to the identified-track fallback', async () => {
    mocks.searchSpotifyBest.mockResolvedValue(null);
    mocks.identifyCanonicalTrack.mockResolvedValue(
      canonicalTrack({
        title: 'Blinding Lights',
        artist: 'The Weeknd',
        durationMs: 200_000,
        isrc: 'USUM71900028',
        provider: 'deezer',
      }),
    );

    const result = await makeManager().resolve('blinding lights', requestedBy);

    expect(result.tracks).toHaveLength(1);
    // Only the speculative search ran: the confident seed answered the
    // identified track without a single plan query.
    expect(mocks.nodeResolve).toHaveBeenCalledTimes(1);
    expect(mocks.nodeResolve).toHaveBeenCalledWith('ytsearch:blinding lights');
  });

  it('does not start one for a pinned source', async () => {
    mocks.searchSpotifyBest.mockReturnValue(new Promise(() => undefined));

    void makeManager().resolve('blinding lights', requestedBy, 'youtube');
    await Promise.resolve();

    expect(mocks.searchSpotifyBest).toHaveBeenCalledTimes(1);
    expect(mocks.nodeResolve).not.toHaveBeenCalled();
  });

  it('does not start one for a direct URL', async () => {
    mocks.nodeResolve.mockResolvedValue(searchResponse());

    await makeManager()
      .resolve('https://example.com/song.mp3', requestedBy)
      .catch(() => undefined);

    expect(mocks.searchSpotifyBest).not.toHaveBeenCalled();
    // The one lookup is the direct load of the URL itself, not a text search.
    expect(mocks.nodeResolve).toHaveBeenCalledTimes(1);
    expect(mocks.nodeResolve).toHaveBeenCalledWith('https://example.com/song.mp3');
  });

  it('does not start one for a Spotify link', async () => {
    mocks.nodeResolve.mockResolvedValue(searchResponse(goodUpload));
    const resolveSpotify = vi.spyOn(await import('./spotify-resolver.js'), 'resolveSpotifyUrl');
    resolveSpotify.mockResolvedValue({ tracks: [spotifyTrack], collectionName: null });

    await makeManager().resolve('https://open.spotify.com/track/abc', requestedBy);

    expect(mocks.searchSpotifyBest).not.toHaveBeenCalled();
    // Exactly what the unseeded resolver makes for this track: its ISRC query,
    // which the confident upload answers. A speculative raw-text search would
    // have been a second, different call.
    expect(mocks.nodeResolve.mock.calls.map(([query]) => query)).toEqual([
      `ytsearch:${spotifyTrack.isrc ?? ''}`,
    ]);
  });
});

describe('MusicManager songs queued by name', () => {
  const songs = Array.from({ length: 120 }, (_unused, index) => ({
    ...spotifyTrack,
    title: `Song ${String(index)}`,
    isrc: null,
    spotifyUrl: `https://open.spotify.com/track/s${String(index)}`,
  }));

  it('searches for the first song of a playlist only', async () => {
    const resolveSpotify = vi.spyOn(await import('./spotify-resolver.js'), 'resolveSpotifyUrl');
    resolveSpotify.mockResolvedValue({
      tracks: [spotifyTrack, ...songs.slice(0, 49)],
      collectionName: 'Mix',
      more: () => Promise.resolve(songs.slice(49)),
    });

    const result = await makeManager().resolve('https://open.spotify.com/playlist/p', requestedBy);
    expect(result.tracks.map((song) => song.encoded)).toEqual(['enc-good']);
    const searches = mocks.nodeResolve.mock.calls.length;

    const rest: QueuedTrack[] = [];
    const count = await result.background?.run((tracks) => {
      rest.push(...tracks);
      return Promise.resolve();
    });

    expect(count).toBe(120);
    expect(rest.map((song) => song.title)).toEqual(songs.map((song) => song.title));
    expect(rest.every((song) => song.encoded === '' && song.source === 'spotify')).toBe(true);
    expect(mocks.nodeResolve.mock.calls).toHaveLength(searches);
  });

  it('names the songs it passed over and those that cannot be played', async () => {
    const resolveSpotify = vi.spyOn(await import('./spotify-resolver.js'), 'resolveSpotifyUrl');
    const missing = {
      ...spotifyTrack,
      title: 'Zzyzx Unreleased',
      artist: 'Nobody',
      durationMs: 95_000,
      isrc: null,
      spotifyUrl: 'x',
    };
    const podcast = { title: 'A podcast', artist: '', reason: 'Not a music track' };
    const unusable: (typeof podcast)[] = [];
    resolveSpotify.mockResolvedValue({
      tracks: [missing, spotifyTrack, ...songs.slice(0, 48)],
      collectionName: 'Mix',
      leftOut: unusable,
      more: () => {
        unusable.push(podcast);
        return Promise.resolve([]);
      },
    });
    const result = await makeManager().resolve('https://open.spotify.com/playlist/p', requestedBy);
    await result.background?.run(() => Promise.resolve());
    expect(result.leftOut?.map((song) => song.title)).toEqual(
      expect.arrayContaining(['Zzyzx Unreleased', 'A podcast']),
    );
    expect(result.leftOut?.map((song) => song.title)).not.toContain('Blinding Lights');
  });

  it('finds the audio later and keeps the Spotify identity and requester', async () => {
    const found = await makeManager().resolvePending(pendingFromSpotify(spotifyTrack, requestedBy));
    expect(found).toMatchObject({
      encoded: 'enc-good',
      title: 'Blinding Lights',
      author: 'The Weeknd',
      uri: spotifyTrack.spotifyUrl,
      source: 'spotify',
      playbackSource: 'youtube',
      requestedById: 'u1',
    });
  });

  it('reads the ISRC back for a song that lost it in storage', async () => {
    const resolveSpotify = vi.spyOn(await import('./spotify-resolver.js'), 'resolveSpotifyUrl');
    resolveSpotify.mockResolvedValue({ tracks: [spotifyTrack], collectionName: null });
    const { match: _match, ...stored } = pendingFromSpotify(spotifyTrack, requestedBy);

    await makeManager().resolvePending(stored);
    expect(mocks.nodeResolve).toHaveBeenCalledWith(`ytsearch:${spotifyTrack.isrc ?? ''}`);

    // Spotify being down is no reason not to play the song.
    resolveSpotify.mockRejectedValue(new Error('Spotify is down'));
    expect(await makeManager().resolvePending(stored)).toMatchObject({ encoded: 'enc-good' });
  });

  it('answers null when nothing matches', async () => {
    mocks.nodeResolve.mockResolvedValue({ loadType: 'empty', data: {} });
    const pending = pendingFromSpotify(spotifyTrack, requestedBy);
    expect(await makeManager().resolvePending(pending)).toBeNull();
  });
});

describe('MusicManager shared search cache', () => {
  function sharedManager(redis: unknown): InstanceType<typeof MusicManager> {
    return new MusicManager({
      client: {} as Client,
      node: { name: 'main', url: 'localhost:2333', auth: 'x', secure: false },
      store: {} as never,
      guilds: {} as never,
      spotify: {} as never,
      sharedCacheRedis: () => redis as never,
    });
  }
  const fake = (stored: string | null = null) => ({
    status: 'ready',
    get: vi.fn().mockResolvedValue(stored),
    set: vi.fn().mockResolvedValue('OK'),
  });

  it('searches once, writes L1 and L2, and then serves L1 without Redis', async () => {
    const redis = fake();
    const manager = sharedManager(redis);
    mocks.searchSpotifyBest.mockResolvedValue(null);

    await manager.resolve('blinding lights the weeknd', requestedBy);
    const searches = mocks.nodeResolve.mock.calls.length;
    const gets = redis.get.mock.calls.length;
    await manager.resolve('blinding lights the weeknd', requestedBy);

    expect(searches).toBeGreaterThan(0);
    const searchSet = redis.set.mock.calls.find((call) =>
      String(call[0]).includes(':v1:search:ytsearch:blinding lights the weeknd'),
    );
    expect(searchSet?.[2]).toBe('PX');
    expect(searchSet?.[3]).toBe(30 * 60_000);
    expect(mocks.nodeResolve.mock.calls.length).toBe(searches);
    expect(redis.get.mock.calls.length).toBe(gets);
  });

  it('serves a search from L2 without asking Lavalink', async () => {
    const stored = JSON.stringify({ expiresAt: Date.now() + 60_000, value: [goodUpload] });
    const redis = fake(stored);
    mocks.searchSpotifyBest.mockResolvedValue(null);

    const result = await sharedManager(redis).resolve('blinding lights the weeknd', requestedBy);

    expect(result.tracks[0]?.title).toBe('Blinding Lights (Official Audio)');
    expect(mocks.nodeResolve).not.toHaveBeenCalled();
  });

  it('still works when Redis is down or the value is malformed', async () => {
    mocks.searchSpotifyBest.mockResolvedValue(null);
    const down = { ...fake(), status: 'end' };
    await sharedManager(down).resolve('blinding lights the weeknd', requestedBy);
    expect(down.get).not.toHaveBeenCalled();

    mocks.nodeResolve.mockClear();
    const bad = fake('{garbage');
    await sharedManager(bad).resolve('blinding lights the weeknd', requestedBy);
    expect(mocks.nodeResolve).toHaveBeenCalled();
  });
});

describe('MusicManager typed-query alias', () => {
  /** One Redis for every "bot" in a test: a Map that honours GET/SET. */
  function sharedRedis() {
    const store = new Map<string, string>();
    return {
      store,
      status: 'ready',
      get: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
      set: vi.fn((key: string, value: string) => {
        store.set(key, value);
        return Promise.resolve('OK');
      }),
    };
  }
  function bot(redis: unknown): InstanceType<typeof MusicManager> {
    return new MusicManager({
      client: {} as Client,
      node: { name: 'main', url: 'localhost:2333', auth: 'x', secure: false },
      store: {} as never,
      guilds: {} as never,
      spotify: {} as never,
      sharedCacheRedis: () => redis as never,
    });
  }
  const pasooriUploads = (): unknown[] => [
    lavalinkTrack('Pasoori | Ali Sethi x Shae Gill | Coke Studio', 'Coke Studio', 'orig'),
  ];
  const aliasKeys = (redis: ReturnType<typeof sharedRedis>): string[] =>
    [...redis.store.keys()].filter((key) => key.includes(':query-alias-v1:'));
  const nothingAsked = (): void => {
    expect(mocks.searchSpotifyBest).not.toHaveBeenCalled();
    expect(mocks.identifyCanonicalTrack).not.toHaveBeenCalled();
    expect(mocks.nodeResolve).not.toHaveBeenCalled();
  };

  beforeEach(() => {
    mocks.searchSpotifyBest.mockResolvedValue(null);
    mocks.nodeResolve.mockResolvedValue(searchResponse(...pasooriUploads()));
  });

  it('answers a repeat on another bot with no Spotify, Deezer/Apple or Lavalink call', async () => {
    const redis = sharedRedis();
    const first = await bot(redis).resolve('Pasoori Ali Sethi', requestedBy);
    expect(first.tracks[0]?.title).toBe('Pasoori | Ali Sethi x Shae Gill | Coke Studio');
    expect(aliasKeys(redis)).toHaveLength(1);

    vi.clearAllMocks();
    const second = await bot(redis).resolve('  pasoori   ali SETHI ', { id: 'u2', name: 'other' });
    nothingAsked();
    expect(second.tracks[0]).toMatchObject({
      title: first.tracks[0]?.title,
      author: first.tracks[0]?.author,
      source: first.tracks[0]?.source,
      playbackSource: 'youtube',
      encoded: first.tracks[0]?.encoded,
      requestedById: 'u2',
    });
  });

  it('keeps the same bot instant on a repeat, from memory', async () => {
    const manager = bot(sharedRedis());
    await manager.resolve('pasoori ali sethi', requestedBy);
    vi.clearAllMocks();
    await manager.resolve('pasoori ali sethi', requestedBy);
    nothingAsked();
  });

  it('aliases a Spotify hit too, keeping the Spotify identity', async () => {
    const redis = sharedRedis();
    mocks.searchSpotifyBest.mockResolvedValue({
      kind: 'track',
      url: spotifyTrack.spotifyUrl,
      name: spotifyTrack.title,
      artist: spotifyTrack.artist,
      track: spotifyTrack,
    });
    mocks.nodeResolve.mockResolvedValue(searchResponse(goodUpload));
    const first = await bot(redis).resolve('blinding lights', requestedBy);
    expect(first.tracks[0]?.source).toBe('spotify');

    vi.clearAllMocks();
    const second = await bot(redis).resolve('blinding lights', requestedBy);
    nothingAsked();
    expect(second.tracks[0]).toMatchObject({
      title: 'Blinding Lights',
      author: 'The Weeknd',
      source: 'spotify',
      uri: spotifyTrack.spotifyUrl,
    });
  });

  it('keys a version word separately from the bare query', async () => {
    const redis = sharedRedis();
    await bot(redis).resolve('pasoori', requestedBy);
    vi.clearAllMocks();
    mocks.searchSpotifyBest.mockResolvedValue(null);
    mocks.nodeResolve.mockResolvedValue(
      searchResponse(lavalinkTrack('Pasoori (Acoustic)', 'Ali Sethi - Topic', 'acoustic')),
    );
    await bot(redis).resolve('pasoori acoustic', requestedBy);
    expect(mocks.searchSpotifyBest).toHaveBeenCalledWith('pasoori acoustic');
    expect(aliasKeys(redis)).toHaveLength(2);
  });

  it('lets a source pin neither read nor write the unpinned alias', async () => {
    const redis = sharedRedis();
    await bot(redis).resolve('pasoori ali sethi', requestedBy, 'youtube');
    expect(aliasKeys(redis)).toHaveLength(0);

    await bot(redis).resolve('pasoori ali sethi', requestedBy);
    expect(aliasKeys(redis)).toHaveLength(1);

    vi.clearAllMocks();
    mocks.searchSpotifyBest.mockResolvedValue(null);
    mocks.nodeResolve.mockResolvedValue(searchResponse(...pasooriUploads()));
    await bot(redis).resolve('pasoori ali sethi', requestedBy, 'youtube');
    // The pinned call went through the normal path despite the alias.
    expect(mocks.searchSpotifyBest).toHaveBeenCalledTimes(1);
  });

  it('falls back to a normal resolve when the aliased resolution is gone', async () => {
    const redis = sharedRedis();
    await bot(redis).resolve('pasoori ali sethi', requestedBy);
    for (const key of [...redis.store.keys()]) {
      if (key.includes(':resolve:')) redis.store.delete(key);
    }

    vi.clearAllMocks();
    mocks.searchSpotifyBest.mockResolvedValue(null);
    mocks.nodeResolve.mockResolvedValue(searchResponse(...pasooriUploads()));
    const result = await bot(redis).resolve('pasoori ali sethi', requestedBy);
    expect(result.tracks[0]?.title).toBe('Pasoori | Ali Sethi x Shae Gill | Coke Studio');
    expect(mocks.searchSpotifyBest).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['garbage', '{not json'],
    ['an old shape', JSON.stringify({ expiresAt: Date.now() + 60_000, value: { key: 7 } })],
    [
      'an unknown source',
      JSON.stringify({
        expiresAt: Date.now() + 60_000,
        value: { key: 'k', title: 't', author: 'a', artworkUrl: null, uri: null, source: 'tidal' },
      }),
    ],
    [
      'an expired envelope',
      JSON.stringify({
        expiresAt: Date.now() - 1,
        value: {
          key: 'k',
          title: 't',
          author: 'a',
          artworkUrl: null,
          uri: null,
          source: 'youtube',
        },
      }),
    ],
  ])('ignores %s under the alias key', async (_name, raw) => {
    const redis = sharedRedis();
    redis.store.set(sharedCacheKey('query-alias-v1', 'pasoori ali sethi'), raw);
    const result = await bot(redis).resolve('Pasoori Ali Sethi', requestedBy);
    expect(result.tracks[0]?.title).toBe('Pasoori | Ali Sethi x Shae Gill | Coke Studio');
    expect(mocks.searchSpotifyBest).toHaveBeenCalledTimes(1);
  });

  it('does not alias an answer built on a failed Spotify search', async () => {
    const redis = sharedRedis();
    mocks.spotifySettled = false;
    const result = await bot(redis).resolve('pasoori ali sethi', requestedBy);
    expect(result.tracks).toHaveLength(1);
    expect(aliasKeys(redis)).toHaveLength(0);
  });

  it('does not alias an answer built on a provisional Spotify refusal', async () => {
    // Same signal the resolver raises for a refusal whose original lookup failed.
    const redis = sharedRedis();
    mocks.spotifySettled = false;
    mocks.identifyCanonicalTrack.mockResolvedValue(
      canonicalTrack({
        title: 'Pasoori',
        artist: 'Ali Sethi',
        durationMs: 200_000,
        provider: 'deezer',
      }),
    );
    await bot(redis).resolve('pasoori ali sethi', requestedBy);
    expect(aliasKeys(redis)).toHaveLength(0);
  });

  it('does not alias when Deezer/Apple errored, however the query then resolved', async () => {
    const redis = sharedRedis();
    mocks.identifySettled = false;
    await bot(redis).resolve('pasoori ali sethi', requestedBy);
    expect(aliasKeys(redis)).toHaveLength(0);
    mocks.identifyCanonicalTrack.mockRejectedValue(new Error('timeout'));
    mocks.identifySettled = true;
    await bot(redis).resolve('pasoori ali sethi', requestedBy);
    expect(aliasKeys(redis)).toHaveLength(0);
  });

  it('does not alias when an identified track had no playable match and the query fell through', async () => {
    const redis = sharedRedis();
    mocks.identifyCanonicalTrack.mockResolvedValue(
      canonicalTrack({
        title: 'Blinding Lights',
        artist: 'The Weeknd',
        durationMs: 200_000,
        isrc: 'USUM71900028',
        provider: 'deezer',
      }),
    );
    const result = await bot(redis).resolve('pasoori ali sethi', requestedBy);
    expect(result.tracks[0]?.title).toBe('Pasoori | Ali Sethi x Shae Gill | Coke Studio');
    expect(aliasKeys(redis)).toHaveLength(0);
  });

  it('does not alias after a Spotify hit that fell through', async () => {
    const redis = sharedRedis();
    mocks.searchSpotifyBest.mockResolvedValue({
      kind: 'playlist',
      url: 'https://open.spotify.com/playlist/p',
      name: 'x',
      artist: null,
    });
    const spotifyModule = await import('./spotify-resolver.js');
    vi.spyOn(spotifyModule, 'resolveSpotifyUrl').mockRejectedValue(new Error('gone'));
    await bot(redis).resolve('pasoori ali sethi', requestedBy);
    expect(aliasKeys(redis)).toHaveLength(0);
  });

  it('aliases a settled refusal plus settled no-match, and a later settled resolve after an outage', async () => {
    const redis = sharedRedis();
    mocks.spotifySettled = false;
    await bot(redis).resolve('pasoori ali sethi', requestedBy);
    expect(aliasKeys(redis)).toHaveLength(0);

    mocks.spotifySettled = true;
    await bot(redis).resolve('pasoori ali sethi', requestedBy);
    expect(aliasKeys(redis)).toHaveLength(1);
  });

  it('never aliases a failed resolution', async () => {
    const redis = sharedRedis();
    mocks.nodeResolve.mockResolvedValue(searchResponse());
    await expect(bot(redis).resolve('qqq zzz', requestedBy)).rejects.toThrow();
    expect(aliasKeys(redis)).toHaveLength(0);
    // Nothing is remembered, so the next attempt asks again.
    vi.clearAllMocks();
    mocks.searchSpotifyBest.mockResolvedValue(null);
    mocks.nodeResolve.mockResolvedValue(searchResponse());
    await expect(bot(redis).resolve('qqq zzz', requestedBy)).rejects.toThrow();
    expect(mocks.searchSpotifyBest).toHaveBeenCalledTimes(1);
  });

  it('never aliases a result the resolver rejected as low confidence', async () => {
    const redis = sharedRedis();
    mocks.nodeResolve.mockResolvedValue(
      searchResponse(lavalinkTrack('Totally Unrelated Song', 'Nobody', 'bad')),
    );
    await expect(bot(redis).resolve('pasoori ali sethi', requestedBy)).rejects.toThrow();
    expect(aliasKeys(redis)).toHaveLength(0);
  });
});

describe('MusicManager.resolveCandidate', () => {
  it('neither reads nor writes the resolution cache', async () => {
    const redis = {
      status: 'ready',
      get: vi.fn().mockResolvedValue(null),
      set: vi.fn().mockResolvedValue('OK'),
    };
    const manager = new MusicManager({
      client: {} as Client,
      node: { name: 'main', url: 'localhost:2333', auth: 'x', secure: false },
      store: {} as never,
      guilds: {} as never,
      spotify: {} as never,
      sharedCacheRedis: () => redis as never,
    });
    (manager.shoukaku as unknown as { getIdealNode: () => unknown }).getIdealNode = () => ({
      rest: { resolve: mocks.nodeResolve },
    });

    await manager.resolveCandidate({ title: 'Blinding Lights', artist: 'The Weeknd' });
    await manager.resolveCandidate({ title: 'Blinding Lights', artist: 'The Weeknd' });

    const keys = [...redis.get.mock.calls, ...redis.set.mock.calls].map((call) => String(call[0]));
    expect(keys.some((key) => key.includes(':resolve:'))).toBe(false);
  });
});

describe('resolution adapter codec', () => {
  const resolved = {
    candidate: {} as never,
    provider: 'youtube' as const,
    score: 88,
    reasons: ['title'],
    authoritative: false,
  };

  function setup(stored: string | null = null) {
    const redis = {
      status: 'ready',
      get: vi.fn().mockResolvedValue(stored),
      set: vi.fn().mockResolvedValue('OK'),
    };
    const adapter = resolutionAdapter(new SharedCacheTier({ redis: () => redis as never }));
    return { redis, adapter };
  }

  it('round-trips and rebuilds the candidate from the track', async () => {
    const { redis, adapter } = setup();
    adapter.write('k', { ...resolved, candidate: { track: goodUpload } as never }, 1000);
    const payload = redis.set.mock.calls[0]?.[1] as string;
    expect(redis.set.mock.calls[0]?.[0]).toBe(sharedCacheKey('resolve', 'k'));

    const read = setup(payload).adapter;
    const hit = await read.read('k');
    expect(hit?.value.provider).toBe('youtube');
    expect(hit?.value.score).toBe(88);
    expect(hit?.value.candidate).toMatchObject({
      title: 'Blinding Lights (Official Audio)',
      author: 'The Weeknd - Topic',
      identifier: 'good',
      durationMs: 200_000,
    });
    expect(hit?.value.candidate.track).toMatchObject({ encoded: 'enc-good' });
  });

  it.each([
    [
      'unknown provider',
      { track: goodUpload, provider: 'spotify', score: 1, reasons: [], authoritative: true },
    ],
    [
      'bad track',
      { track: { encoded: 1 }, provider: 'youtube', score: 1, reasons: [], authoritative: true },
    ],
  ])('treats %s as a miss', async (_name, value) => {
    const { adapter } = setup(JSON.stringify({ expiresAt: Date.now() + 60_000, value }));
    await expect(adapter.read('k')).resolves.toBeUndefined();
  });
});

describe('MusicManager platform links and the scsearch: guard', () => {
  const track = {
    title: 'Blinding Lights',
    author: 'The Weeknd',
    uri: null,
  } as unknown as Parameters<InstanceType<typeof MusicManager>['platformLinksFor']>[0];

  it('never sends scsearch: to Lavalink while SoundCloud is disabled', async () => {
    resetPlatformLinksCache();
    mocks.nodeResolve.mockResolvedValue(searchResponse(goodUpload));

    const links = await makeManager().platformLinksFor(track);

    const queries = mocks.nodeResolve.mock.calls.map(([query]) => query);
    expect(queries.some((query) => query.startsWith('scsearch:'))).toBe(false);
    expect(queries).toContain('ytsearch:Blinding Lights The Weeknd');
    expect(links.soundcloud).toBeNull();
  });

  it('the central guard refuses a scsearch: identifier that gets past the call-site filters', async () => {
    // Bypass platform-links' own SoundCloud filter: drive a scsearch: lookup
    // straight into the manager's lookup callback, as a future caller might.
    let looked: unknown = 'unset';
    mocks.linksImpl = async (...args: unknown[]) => {
      const searchUri = args[1] as (query: string) => Promise<string | null>;
      looked = await searchUri('scsearch:Blinding Lights The Weeknd');
      return { youtube: null, spotify: null, appleMusic: null, soundcloud: null };
    };

    await makeManager().platformLinksFor(track);

    expect(looked).toBeNull();
    expect(mocks.nodeResolve).not.toHaveBeenCalled();
  });
});
