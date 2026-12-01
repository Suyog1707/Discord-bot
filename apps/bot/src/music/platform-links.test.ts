/**
 * Platform links must honour the SoundCloud policy: while SOUNDCLOUD_ENABLED is
 * off the bot never sends a `scsearch:` query, not even to decorate the
 * now-playing embed.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./spotify-resolver.js', () => ({
  searchSpotifyTrack: vi.fn(() => Promise.resolve(null)),
}));

const { resolvePlatformLinks, resetPlatformLinksCache } = await import('./platform-links.js');

const track = { title: 'Blinding Lights', author: 'The Weeknd', uri: null };

beforeEach(() => {
  resetPlatformLinksCache();
  vi.stubGlobal(
    'fetch',
    vi.fn(() => Promise.resolve({ ok: false })),
  );
});

describe('resolvePlatformLinks', () => {
  it('never searches SoundCloud while it is disabled', async () => {
    const searchUri = vi.fn((query: string) => Promise.resolve(`uri-for:${query}`));

    const links = await resolvePlatformLinks(track, searchUri, { soundcloudEnabled: false });

    const queries = searchUri.mock.calls.map(([query]) => query);
    expect(queries.some((query) => query.startsWith('scsearch:'))).toBe(false);
    expect(queries).toContain('ytsearch:Blinding Lights The Weeknd');
    expect(links.soundcloud).toBeNull();
  });

  it('searches SoundCloud when it is enabled', async () => {
    const searchUri = vi.fn((query: string) => Promise.resolve(`uri-for:${query}`));

    const links = await resolvePlatformLinks(track, searchUri, { soundcloudEnabled: true });

    expect(searchUri).toHaveBeenCalledWith('scsearch:Blinding Lights The Weeknd');
    expect(links.soundcloud).toBe('uri-for:scsearch:Blinding Lights The Weeknd');
  });

  it('keeps a SoundCloud track uri even while disabled, at no search cost', async () => {
    const searchUri = vi.fn((query: string) => Promise.resolve(`uri-for:${query}`));
    const uri = 'https://soundcloud.com/theweeknd/blinding-lights';

    const links = await resolvePlatformLinks({ ...track, uri }, searchUri, {
      soundcloudEnabled: false,
    });

    expect(links.soundcloud).toBe(uri);
    expect(searchUri.mock.calls.some(([query]) => query.startsWith('scsearch:'))).toBe(false);
  });

  it('does not serve a result cached under the other flag value', async () => {
    const searchUri = vi.fn((query: string) => Promise.resolve(`uri-for:${query}`));

    await resolvePlatformLinks(track, searchUri, { soundcloudEnabled: false });
    const links = await resolvePlatformLinks(track, searchUri, { soundcloudEnabled: true });

    expect(links.soundcloud).not.toBeNull();
  });
});
