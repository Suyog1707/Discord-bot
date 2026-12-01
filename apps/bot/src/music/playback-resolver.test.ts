import { describe, expect, it, vi } from 'vitest';

import { canonicalKey, canonicalTrack, type CanonicalTrack } from './canonical-track.js';
import {
  isCleanAudio,
  isConfident,
  rankCandidates,
  requestedVariantsOf,
  type MatchCandidate,
  type PlaybackProvider,
} from './candidate-matcher.js';
import {
  formatResolutionTrace,
  resolvePlayback as resolveWithDefaults,
  ResolutionCache,
  type ProviderSearch,
  type ResolvedPlayback,
  type ResolveOptions,
} from './playback-resolver.js';
import type { SharedAdapter } from './shared-cache.js';
import { DEFAULT_DURATION_RULES, YOUTUBE_WEIGHTS } from './match-config.js';
import { buildSearchQuery } from './track.js';

// Exercise the supported explicit SoundCloud-first policy in the existing
// scheduling tests; production defaults are verified separately below.
function resolvePlayback(
  wanted: CanonicalTrack,
  search: ProviderSearch<MatchCandidate>,
  options: ResolveOptions = {},
) {
  return resolveWithDefaults(wanted, search, { order: ['soundcloud', 'youtube'], ...options });
}

let seq = 0;
function upload(
  title: string,
  author: string,
  durationMs: number,
  extra: Partial<MatchCandidate> = {},
): MatchCandidate {
  seq += 1;
  return { title, author, durationMs, isStream: false, identifier: `id-${String(seq)}`, ...extra };
}

const wanted: CanonicalTrack = canonicalTrack({
  title: 'Blinding Lights',
  artist: 'The Weeknd',
  album: 'After Hours',
  durationMs: 200_000,
  isrc: 'USUM71900028',
  provider: 'spotify',
});

/**
 * A stub catalogue. Every query against a provider returns that provider's
 * whole shelf, which keeps these tests about the resolution policy rather than
 * about how a particular search engine ranks strings.
 */
function catalogue(shelves: Partial<Record<PlaybackProvider, readonly MatchCandidate[]>>): {
  readonly search: ProviderSearch<MatchCandidate>;
  readonly calls: PlaybackProvider[];
} {
  const calls: PlaybackProvider[] = [];
  const search: ProviderSearch<MatchCandidate> = (_query, provider) => {
    calls.push(provider);
    return Promise.resolve(shelves[provider] ?? []);
  };
  return { search, calls };
}

describe('provider priority', () => {
  it('defaults to YouTube even when SoundCloud also has a confident match', async () => {
    const { search } = catalogue({
      soundcloud: [upload('Blinding Lights', 'The Weeknd', 200_000)],
      youtube: [upload('Blinding Lights (Official Audio)', 'The Weeknd - Topic', 200_000)],
    });
    expect((await resolveWithDefaults(wanted, search)).result?.provider).toBe('youtube');
  });
  it('rejects cutscenes and opening sequences in favour of the recording', async () => {
    const { search } = catalogue({
      youtube: [
        upload('Blinding Lights cutscene', 'The Weeknd', 200_000),
        upload('Blinding Lights opening sequence', 'The Weeknd', 200_000),
        upload('Blinding Lights Lyrics', 'The Weeknd - Topic', 200_000),
      ],
    });
    expect((await resolveWithDefaults(wanted, search)).result?.candidate.title).toBe(
      'Blinding Lights Lyrics',
    );
  });
  it('plays a confident SoundCloud match without ever asking YouTube', async () => {
    const { search, calls } = catalogue({
      soundcloud: [upload('Blinding Lights', 'The Weeknd', 200_000)],
      youtube: [upload('Blinding Lights', 'The Weeknd - Topic', 200_000)],
    });

    const { result, trace } = await resolvePlayback(wanted, search);

    expect(result?.provider).toBe('soundcloud');
    expect(result?.candidate.author).toBe('The Weeknd');
    expect(calls).not.toContain('youtube');
    expect(trace.decision).toBe('play');
  });

  it('falls through to YouTube when SoundCloud has nothing acceptable', async () => {
    const { search, calls } = catalogue({
      // Present on SoundCloud, but as somebody's sped-up bootleg.
      soundcloud: [upload('Blinding Lights (Sped Up)', 'nightcorezone', 150_000)],
      youtube: [upload('Blinding Lights (Official Audio)', 'The Weeknd - Topic', 200_000)],
    });

    const { result, trace } = await resolvePlayback(wanted, search);

    expect(result?.provider).toBe('youtube');
    expect(calls).toContain('soundcloud');
    expect(trace.attempts[0]?.provider).toBe('soundcloud');
    expect(trace.attempts[0]?.decision).not.toBe('play');
  });

  it('falls through when SoundCloud returns nothing at all', async () => {
    const { search } = catalogue({
      soundcloud: [],
      youtube: [upload('Blinding Lights', 'The Weeknd - Topic', 200_000)],
    });

    const { result, trace } = await resolvePlayback(wanted, search);

    expect(result?.provider).toBe('youtube');
    expect(trace.attempts[0]?.decision).toBe('no-candidates');
  });

  it('honours an explicit single-provider order without falling through', async () => {
    const { search, calls } = catalogue({
      soundcloud: [],
      youtube: [upload('Blinding Lights', 'The Weeknd - Topic', 200_000)],
    });

    const { result } = await resolvePlayback(wanted, search, { order: ['soundcloud'] });

    expect(result).toBeNull();
    expect(calls).not.toContain('youtube');
  });
});

describe('rejecting what is not the song', () => {
  it('refuses a movie scene that is the only YouTube result', async () => {
    const { search } = catalogue({
      soundcloud: [],
      youtube: [
        upload('Blinding Lights - Movie Scene | After Hours', 'Film Clips HD', 200_000),
        upload('After Hours Best Scene', 'MovieClips', 205_000),
      ],
    });

    const { result, trace } = await resolvePlayback(wanted, search);

    expect(result).toBeNull();
    expect(trace.decision).toBe('no-match');
    const youtubeAttempt = trace.attempts.find((attempt) => attempt.provider === 'youtube');
    expect(youtubeAttempt?.rejected.length).toBeGreaterThan(0);
    expect(youtubeAttempt?.rejected[0]?.reason).toContain('non-music');
  });

  it('refuses a scene whose title matches but whose runtime does not', async () => {
    const { search } = catalogue({
      soundcloud: [],
      // Clean title, no give-away keyword — caught on runtime plus channel plus
      // the absent artist, not on any word in the title.
      youtube: [upload('Blinding Lights', 'Bollywood Movies Zone', 262_000)],
    });

    const { result } = await resolvePlayback(wanted, search);
    expect(result).toBeNull();
  });

  it('picks the official audio when it sits beside a movie scene', async () => {
    const { search } = catalogue({
      soundcloud: [],
      youtube: [
        upload('Blinding Lights Scene | After Hours', 'Movie Clips', 200_000),
        upload('Blinding Lights (Official Audio)', 'The Weeknd - Topic', 200_000),
      ],
    });

    const { result } = await resolvePlayback(wanted, search);
    expect(result?.candidate.title).toBe('Blinding Lights (Official Audio)');
  });

  it('plays nothing rather than the best of a bad set', async () => {
    const { search } = catalogue({
      soundcloud: [upload('Blinding Lights (DJ Mashup)', 'partyedits', 320_000)],
      youtube: [
        upload('Blinding Lights REACTION', 'Reactor', 480_000),
        upload('The Weeknd Interview 2020', 'TalkShow', 900_000),
      ],
    });

    const { result, trace } = await resolvePlayback(wanted, search);

    expect(result).toBeNull();
    expect(trace.decision).toBe('no-match');
    expect(trace.attempts).toHaveLength(2);
  });
});

describe('version preservation', () => {
  it('prefers the original when no variant was requested', async () => {
    const { search } = catalogue({
      soundcloud: [
        upload('Blinding Lights (Chill Remix)', 'The Weeknd', 201_000),
        upload('Blinding Lights', 'The Weeknd', 200_000),
      ],
    });

    const { result } = await resolvePlayback(wanted, search);
    expect(result?.candidate.title).toBe('Blinding Lights');
  });

  it('plays the remix when the user asked for one', async () => {
    const { search } = catalogue({
      soundcloud: [
        upload('Blinding Lights', 'The Weeknd', 200_000),
        upload('Blinding Lights (Chill Remix)', 'The Weeknd', 201_000),
      ],
    });

    const { result } = await resolvePlayback(wanted, search, {
      requestedVariants: requestedVariantsOf('blinding lights remix'),
    });
    expect(result?.candidate.title).toBe('Blinding Lights (Chill Remix)');
  });

  it('prefers the studio recording when a live take is not what was asked for', async () => {
    const { search } = catalogue({
      soundcloud: [
        upload('Blinding Lights (Live at Wembley)', 'The Weeknd', 208_000),
        upload('Blinding Lights', 'The Weeknd', 200_000),
      ],
    });

    const { result } = await resolvePlayback(wanted, search);
    expect(result?.candidate.title).toBe('Blinding Lights');
  });
});

describe('choosing between close candidates', () => {
  it('takes the highest-confidence candidate, not the first', async () => {
    const { search } = catalogue({
      soundcloud: [
        // First on the shelf and superficially fine — but nothing attributes it
        // and the runtime is off.
        upload('Blinding Lights', 'FreeMusicArchiveX', 213_000),
        upload('Blinding Lights (Official Audio)', 'The Weeknd', 200_000),
        upload('Blinding Lights', 'someuser2011', 199_000),
      ],
    });

    const { result } = await resolvePlayback(wanted, search);
    expect(result?.candidate.author).toBe('The Weeknd');
    expect(result?.authoritative).toBe(true);
  });
});

describe('error handling', () => {
  it('falls through to YouTube when SoundCloud throws', async () => {
    const search: ProviderSearch<MatchCandidate> = (_query, provider) => {
      if (provider === 'soundcloud') return Promise.reject(new Error('soundcloud unreachable'));
      return Promise.resolve([upload('Blinding Lights', 'The Weeknd - Topic', 200_000)]);
    };

    const { result, trace } = await resolvePlayback(wanted, search);

    expect(result?.provider).toBe('youtube');
    expect(trace.attempts[0]?.decision).toBe('provider-error');
    expect(trace.attempts[0]?.error).toContain('unreachable');
  });

  it('returns no match when every provider fails', async () => {
    const search: ProviderSearch<MatchCandidate> = () => Promise.reject(new Error('node down'));

    const { result, trace } = await resolvePlayback(wanted, search);

    expect(result).toBeNull();
    expect(trace.attempts.every((attempt) => attempt.decision === 'provider-error')).toBe(true);
  });
});

describe('caching', () => {
  it('reuses an accepted resolution without searching again', async () => {
    const cache = new ResolutionCache<MatchCandidate>();
    const spy = vi.fn<ProviderSearch<MatchCandidate>>((_query, provider) =>
      Promise.resolve(
        provider === 'soundcloud' ? [upload('Blinding Lights', 'The Weeknd', 200_000)] : [],
      ),
    );

    const first = await resolvePlayback(wanted, spy, { cache });
    const callsAfterFirst = spy.mock.calls.length;
    const second = await resolvePlayback(wanted, spy, { cache });

    expect(first.result).not.toBeNull();
    expect(second.result?.candidate.identifier).toBe(first.result?.candidate.identifier);
    expect(spy.mock.calls.length).toBe(callsAfterFirst);
    expect(second.trace.cached).toBe(true);
  });

  it('never caches a resolution it refused', async () => {
    const cache = new ResolutionCache<MatchCandidate>();
    const { search } = catalogue({
      soundcloud: [upload('Blinding Lights REACTION', 'Reactor', 480_000)],
      youtube: [],
    });

    const { result } = await resolvePlayback(wanted, search, { cache });

    expect(result).toBeNull();
    expect(cache.size).toBe(0);
  });

  it('shares one entry between catalogues that agree on the ISRC', async () => {
    const cache = new ResolutionCache<MatchCandidate>();
    const { search } = catalogue({
      soundcloud: [upload('Blinding Lights', 'The Weeknd', 200_000)],
    });
    const fromDeezer = canonicalTrack({
      title: 'Blinding Lights',
      artist: 'The Weeknd',
      durationMs: 199_000,
      isrc: 'usum7-1900028',
      provider: 'deezer',
    });

    await resolvePlayback(wanted, search, { cache });
    const second = await resolvePlayback(fromDeezer, search, { cache });

    expect(second.trace.cached).toBe(true);
    expect(cache.size).toBe(1);
  });
});

describe('resolution trace', () => {
  it('reads as a diagnosis of what happened', async () => {
    const { search } = catalogue({
      soundcloud: [upload('Blinding Lights (Sped Up)', 'nightcorezone', 150_000)],
      youtube: [upload('Blinding Lights (Official Audio)', 'The Weeknd - Topic', 200_000)],
    });

    const { trace } = await resolvePlayback(wanted, search);
    const text = formatResolutionTrace(trace);

    expect(text).toContain('[MusicResolver]');
    expect(text).toContain('Track: Blinding Lights');
    expect(text).toContain('ISRC: USUM71900028');
    expect(text).toContain('SoundCloud candidates:');
    expect(text).toContain('YouTube candidates:');
    expect(text).toContain('Decision: PLAY from youtube');
  });
});

describe('direct URLs', () => {
  it('passes an HTTP audio URL through untouched, whatever the source preference', () => {
    // The resolver is not involved for a URL: the user named the exact object,
    // and this is what keeps direct HTTP playback working.
    const url = 'https://cdn.example.com/audio/track.mp3';
    expect(buildSearchQuery(url, 'youtube')).toBe(url);
    expect(buildSearchQuery(url, 'soundcloud')).toBe(url);
  });

  it('still turns free text into a provider search', () => {
    expect(buildSearchQuery('blinding lights', 'soundcloud')).toBe('scsearch:blinding lights');
    expect(buildSearchQuery('blinding lights', 'youtube')).toBe('ytsearch:blinding lights');
  });
});

describe('cache and provider pinning', () => {
  it('ignores a cached entry for a provider this call excluded', async () => {
    const cache = new ResolutionCache<MatchCandidate>();
    const { search } = catalogue({
      soundcloud: [upload('Blinding Lights', 'The Weeknd', 200_000)],
      youtube: [upload('Blinding Lights (Official Audio)', 'The Weeknd - Topic', 200_000)],
    });

    const first = await resolvePlayback(wanted, search, { cache });
    expect(first.result?.provider).toBe('soundcloud');

    // Stream recovery pins the walk to the *other* provider. Handing back the
    // cached SoundCloud entry here would return the track that just died.
    const recovery = await resolvePlayback(wanted, search, { cache, order: ['youtube'] });
    expect(recovery.result?.provider).toBe('youtube');
    expect(recovery.trace.cached).toBe(false);
  });
});

describe('searching providers side by side', () => {
  /**
   * SoundCloud still decides first: a confident answer there never touches
   * YouTube, and YouTube's answer is used only once SoundCloud has given up.
   * What changed is *when* YouTube starts — as soon as SoundCloud is unsure,
   * rather than after it has run every query it has.
   */
  const delay = async (ms: number): Promise<void> =>
    new Promise((resolve) => {
      setTimeout(resolve, ms);
    });
  const bootleg = (): MatchCandidate =>
    upload('Blinding Lights (Sped Up)', 'nightcorezone', 150_000);
  const scOriginal = (): MatchCandidate => upload('Blinding Lights', 'The Weeknd', 200_000);
  const ytOfficial = (): MatchCandidate =>
    upload('Blinding Lights (Official Audio)', 'The Weeknd - Topic', 200_000);

  it('starts YouTube while SoundCloud is still unsure, not after it gives up', async () => {
    const events: string[] = [];
    const search: ProviderSearch<MatchCandidate> = async (_query, provider) => {
      events.push(`${provider}:start`);
      await delay(15);
      events.push(`${provider}:end`);
      return provider === 'soundcloud' ? [bootleg()] : [ytOfficial()];
    };

    const { result } = await resolvePlayback(wanted, search);

    expect(result?.provider).toBe('youtube');
    expect(events.indexOf('youtube:start')).toBeLessThan(events.lastIndexOf('soundcloud:end'));
  });

  it('still takes SoundCloud when it comes good, even after YouTube has answered', async () => {
    let soundcloudQueries = 0;
    const search: ProviderSearch<MatchCandidate> = async (_query, provider) => {
      if (provider === 'youtube') return [ytOfficial()];
      soundcloudQueries += 1;
      await delay(10);
      return soundcloudQueries === 1 ? [bootleg()] : [scOriginal()];
    };

    const { result } = await resolvePlayback(wanted, search);

    expect(result?.provider).toBe('soundcloud');
  });

  it('stops the other provider once the answer is in', async () => {
    const calls = { soundcloud: 0, youtube: 0 };
    const search: ProviderSearch<MatchCandidate> = async (_query, provider) => {
      calls[provider] += 1;
      if (provider === 'soundcloud') {
        await delay(5);
        return calls.soundcloud === 1 ? [bootleg()] : [scOriginal()];
      }
      await delay(40);
      // Never confident, so without the stop YouTube would run its whole plan.
      return [bootleg()];
    };

    const { result } = await resolvePlayback(wanted, search);
    await delay(150);

    expect(result?.provider).toBe('soundcloud');
    expect(calls.youtube).toBeLessThanOrEqual(1);
  });

  it('starts YouTube alongside a SoundCloud search that is slow to answer', async () => {
    const calls: PlaybackProvider[] = [];
    const search: ProviderSearch<MatchCandidate> = async (_query, provider) => {
      calls.push(provider);
      if (provider === 'soundcloud') {
        await delay(60);
        return [scOriginal()];
      }
      return [ytOfficial()];
    };

    const { result } = await resolvePlayback(wanted, search, { headStartMs: 10 });

    // The head start ran out, so YouTube was asked — and SoundCloud still won.
    expect(calls).toContain('youtube');
    expect(result?.provider).toBe('soundcloud');
  });

  it('runs the searches after the first in pairs', async () => {
    let inFlight = 0;
    let peak = 0;
    const search: ProviderSearch<MatchCandidate> = async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await delay(5);
      inFlight -= 1;
      return [bootleg()];
    };

    const { trace } = await resolvePlayback(wanted, search, { order: ['youtube'] });

    expect(peak).toBe(2);
    // Every query in the plan still ran: pairing changes the timing, not the plan.
    expect(trace.attempts[0]?.queriesRun).toBeGreaterThan(2);
  });
});

describe('seeded candidates', () => {
  const good = (): MatchCandidate => upload('Blinding Lights', 'The Weeknd - Topic', 200_000);

  it('answers from a confident seed without running any plan query', async () => {
    const { search, calls } = catalogue({ youtube: [upload('Blinding Lights', 'x', 1_000)] });
    const seeded = good();

    const { result, trace } = await resolveWithDefaults(wanted, search, {
      order: ['youtube'],
      seed: { provider: 'youtube', candidates: Promise.resolve([seeded]) },
    });

    expect(result?.candidate).toBe(seeded);
    expect(calls).toHaveLength(0);
    expect(trace.attempts[0]?.queriesRun).toBe(0);
    expect(trace.attempts[0]?.seeded).toBe(1);
  });

  it('does not short-circuit on a confident official music video', async () => {
    const video = upload('Blinding Lights (Official Music Video)', 'TheWeekndVEVO', 200_000);
    // The premise: confident by score and attribution, yet not clean audio.
    const [top] = rankCandidates(wanted, [video], {
      provider: 'youtube',
      weights: YOUTUBE_WEIGHTS,
      duration: DEFAULT_DURATION_RULES,
    });
    expect(isConfident(top, YOUTUBE_WEIGHTS)).toBe(true);
    expect(top !== undefined && isCleanAudio(top)).toBe(false);
    const clean = good();
    const { search, calls } = catalogue({ youtube: [clean] });

    const { result, trace } = await resolveWithDefaults(wanted, search, {
      order: ['youtube'],
      seed: { provider: 'youtube', candidates: Promise.resolve([video]) },
    });

    // The plan ran and the lyrics/Topic upload won; the video never entered it.
    expect(calls.length).toBeGreaterThan(0);
    expect(result?.candidate).toBe(clean);
    expect(trace.attempts[0]?.considered).toBe(1);
    expect(trace.attempts[0]?.seeded).toBeUndefined();
  });

  it('ignores an unconfident seed candidate entirely', async () => {
    const weak = upload('Blinding Lights (Sped Up)', 'nightcorezone', 150_000);
    const strong = good();
    const { search } = catalogue({ youtube: [strong] });

    const { result, trace } = await resolveWithDefaults(wanted, search, {
      order: ['youtube'],
      seed: { provider: 'youtube', candidates: Promise.resolve([weak]) },
    });

    expect(result?.candidate).toBe(strong);
    expect(trace.attempts[0]?.considered).toBe(1);
  });

  describe('falling through is identical to having no seed', () => {
    const video = (): MatchCandidate =>
      upload('Blinding Lights (Official Music Video)', 'TheWeekndVEVO', 200_000);
    // Attributed and clearly the song, but only a music video: it would
    // outscore this plan-only shelf's best (acceptable, non-confident) pick.
    const shelf = (): readonly MatchCandidate[] => [
      upload('Blinding Lights (Official Audio)', 'Some Reupload', 200_000, {
        identifier: 'plan-1',
      }),
    ];
    const shapes: readonly (readonly [string, () => Promise<readonly MatchCandidate[]>])[] = [
      ['a confident music video', () => Promise.resolve([video()])],
      [
        'an unconfident seed',
        () => Promise.resolve([upload('Blinding Lights (Sped Up)', 'nightcorezone', 150_000)]),
      ],
      [
        'an attributed music video among junk',
        () =>
          Promise.resolve([
            upload('Blinding Lights reaction', 'Reaction Channel', 90_000),
            video(),
            upload('Blinding Lights movie scene', 'Film Clips', 150_000),
          ]),
      ],
      ['an empty seed', () => Promise.resolve([])],
      ['a rejected seed', () => Promise.reject(new Error('boom'))],
    ];

    it.each(shapes)('%s', async (_name, makeSeed) => {
      const plain = catalogue({ youtube: shelf() });
      const seeded = catalogue({ youtube: shelf() });

      const without = await resolveWithDefaults(wanted, plain.search, { order: ['youtube'] });
      const withSeed = await resolveWithDefaults(wanted, seeded.search, {
        order: ['youtube'],
        seed: { provider: 'youtube', candidates: makeSeed() },
      });

      expect(withSeed.result?.candidate.identifier).toBe(without.result?.candidate.identifier);
      expect(withSeed.result?.provider).toBe(without.result?.provider);
      expect(withSeed.result?.score).toBe(without.result?.score);
      expect(seeded.calls).toEqual(plain.calls);
      expect(withSeed.trace.attempts[0]?.considered).toBe(without.trace.attempts[0]?.considered);
      expect(withSeed.trace.attempts[0]?.seeded).toBeUndefined();
    });
  });

  it('treats a rejected seed exactly like no seed', async () => {
    const strong = good();
    const { search } = catalogue({ youtube: [strong] });
    const seed = Promise.reject(new Error('boom'));

    const withSeed = await resolveWithDefaults(wanted, search, {
      order: ['youtube'],
      seed: { provider: 'youtube', candidates: seed },
    });
    const without = await resolveWithDefaults(wanted, search, { order: ['youtube'] });

    expect(withSeed.result?.candidate).toBe(strong);
    expect(withSeed.result?.score).toBe(without.result?.score);
    expect(withSeed.trace.attempts[0]?.decision).toBe('play');
  });

  it('ignores a seed for a provider that is not in the order', async () => {
    const { search, calls } = catalogue({ youtube: [good()] });
    const seed = Promise.resolve([upload('Blinding Lights', 'The Weeknd', 200_000)]);

    const { result, trace } = await resolveWithDefaults(wanted, search, {
      order: ['youtube'],
      seed: { provider: 'soundcloud', candidates: seed },
    });

    expect(result?.provider).toBe('youtube');
    expect(calls.length).toBeGreaterThan(0);
    expect(trace.attempts[0]?.seeded).toBeUndefined();
  });

  it('does not use a seed on the wrong provider of a multi-provider walk', async () => {
    const { search } = catalogue({ youtube: [good()] });
    const seed = Promise.resolve([upload('Blinding Lights', 'The Weeknd', 200_000)]);

    const { trace } = await resolveWithDefaults(wanted, search, {
      order: ['soundcloud', 'youtube'],
      seed: { provider: 'youtube', candidates: seed },
      headStartMs: 0,
    });

    const soundcloud = trace.attempts.find((attempt) => attempt.provider === 'soundcloud');
    expect(soundcloud?.seeded).toBeUndefined();
  });

  it('stops waiting on a seed that never arrives and runs the plan', async () => {
    const strong = good();
    const { search, calls } = catalogue({ youtube: [strong] });
    const never = new Promise<readonly MatchCandidate[]>(() => undefined);
    const startedAt = Date.now();

    const { result, trace } = await resolveWithDefaults(wanted, search, {
      order: ['youtube'],
      seedWaitMs: 20,
      seed: { provider: 'youtube', candidates: never },
    });

    expect(result?.candidate).toBe(strong);
    expect(calls.length).toBeGreaterThan(0);
    expect(trace.attempts[0]?.seeded).toBeUndefined();
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it('does not merge a seed that arrives after the wait', async () => {
    const strong = good();
    const late = upload('Blinding Lights lyrics', 'someone', 200_000);
    const { search } = catalogue({ youtube: [strong] });
    const seed = new Promise<readonly MatchCandidate[]>((resolve) => {
      setTimeout(() => {
        resolve([late]);
      }, 60);
    });

    const { trace } = await resolveWithDefaults(wanted, search, {
      order: ['youtube'],
      seedWaitMs: 10,
      seed: { provider: 'youtube', candidates: seed },
    });

    expect(trace.attempts[0]?.considered).toBe(1);
  });

  it('never waits on the seed when the resolution cache already has the answer', async () => {
    const cache = new ResolutionCache<MatchCandidate>();
    const { search } = catalogue({ youtube: [good()] });
    await resolveWithDefaults(wanted, search, { order: ['youtube'], cache });

    const never = new Promise<readonly MatchCandidate[]>(() => undefined);
    const { trace } = await resolveWithDefaults(wanted, search, {
      order: ['youtube'],
      cache,
      seed: { provider: 'youtube', candidates: never },
    });

    expect(trace.cached).toBe(true);
  });
});

describe('shared resolution cache', () => {
  const stored = {
    candidate: upload('Blinding Lights', 'The Weeknd', 200_000),
    provider: 'soundcloud' as const,
    score: 90,
    reasons: ['ok'],
    authoritative: true,
  };

  function adapter(hit: typeof stored | undefined): {
    readonly shared: SharedAdapter<ResolvedPlayback<MatchCandidate>>;
    readonly read: ReturnType<typeof vi.fn>;
    readonly write: ReturnType<typeof vi.fn>;
  } {
    const read = vi
      .fn()
      .mockResolvedValue(
        hit === undefined ? undefined : { value: hit, expiresAt: Date.now() + 60_000 },
      );
    const write = vi.fn();
    return { shared: { read, write }, read, write };
  }

  it('uses an L2 hit, promotes it to L1, and does not search', async () => {
    const { shared, read } = adapter(stored);
    const cache = new ResolutionCache<MatchCandidate>(undefined, undefined, shared);
    const spy = vi.fn<ProviderSearch<MatchCandidate>>(() => Promise.resolve([]));

    const first = await resolvePlayback(wanted, spy, { cache });
    const second = await resolvePlayback(wanted, spy, { cache });

    expect(first.trace.cached).toBe(true);
    expect(second.result?.candidate.identifier).toBe(stored.candidate.identifier);
    expect(spy).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not touch the shared tier on an L1 hit', async () => {
    const { shared, read } = adapter(undefined);
    const cache = new ResolutionCache<MatchCandidate>(undefined, undefined, shared);
    cache.set(canonicalKey(wanted), stored);
    await resolvePlayback(
      wanted,
      vi.fn<ProviderSearch<MatchCandidate>>(() => Promise.resolve([])),
      { cache },
    );
    expect(read).not.toHaveBeenCalled();
  });

  it('ignores an L2 entry for a provider the caller excluded', async () => {
    const { shared } = adapter(stored);
    const cache = new ResolutionCache<MatchCandidate>(undefined, undefined, shared);
    const spy = vi.fn<ProviderSearch<MatchCandidate>>(() => Promise.resolve([]));
    const { result } = await resolvePlayback(wanted, spy, { cache, order: ['youtube'] });
    expect(result).toBeNull();
    expect(spy).toHaveBeenCalled();
  });

  it('writes accepted resolutions to both tiers', async () => {
    const { shared, write } = adapter(undefined);
    const cache = new ResolutionCache<MatchCandidate>(undefined, undefined, shared);
    const search = vi.fn<ProviderSearch<MatchCandidate>>(() =>
      Promise.resolve([upload('Blinding Lights', 'The Weeknd', 200_000)]),
    );
    await resolvePlayback(wanted, search, { cache });
    expect(cache.size).toBe(1);
    expect(write).toHaveBeenCalledTimes(1);
  });
});
