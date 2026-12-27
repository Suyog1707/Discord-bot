import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('@/lib/env', () => ({
  getEnv: () => ({
    NEXTAUTH_URL: 'https://music.example.com',
    NODE_ENV: 'production',
    SPOTIFY_CLIENT_ID: 'id',
    SPOTIFY_CLIENT_SECRET: 'secret',
    SPOTIFY_REDIRECT_URI: 'https://music.example.com/api/spotify/callback',
  }),
}));
import { readSpotifySongs } from '@discord-music/shared';

import { authorizeUrl, listPlaylists, spotifyGet } from './client';

const track = { id: 'song', name: 'Song', duration_ms: 200_000, artists: [{ name: 'Artist' }] };
function responses(...bodies: unknown[]) {
  const fetch = vi.fn();
  for (const body of bodies) fetch.mockResolvedValueOnce(new Response(JSON.stringify(body)));
  vi.stubGlobal('fetch', fetch);
  return fetch;
}
const json = (body: unknown) => new Response(JSON.stringify(body));
const limited = (retryAfter: string) =>
  new Response('', { status: 429, headers: { 'Retry-After': retryAfter } });
const readPlaylist = (maxEntries?: number) =>
  readSpotifySongs((url) => spotifyGet('private-token', url), 'playlist', maxEntries);
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
describe('dashboard Spotify client', () => {
  it.each([
    [401, 'Reconnect Spotify'],
    [403, 'own or collaborate'],
    [404, 'private, or deleted'],
    [429, 'Retry in 120 seconds'],
  ])('explains HTTP %s without leaking the upstream body', async (status, message) => {
    vi.stubGlobal(
      'fetch',
      vi
        .fn()
        .mockResolvedValue(
          new Response('private-token-secret', { status, headers: { 'Retry-After': '120' } }),
        ),
    );
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(spotifyGet('private-token', '/me')).rejects.toThrow(message);
      expect(JSON.stringify(log.mock.calls)).not.toContain('private-token-secret');
    } finally {
      log.mockRestore();
    }
  });
  it('uses the public callback and includes CSRF state', () => {
    const url = new URL(authorizeUrl('random-state'));
    expect(url.searchParams.get('redirect_uri')).toBe(
      'https://music.example.com/api/spotify/callback',
    );
    expect(url.searchParams.get('state')).toBe('random-state');
  });
  it('reads a playlist from the current endpoint', async () => {
    const fetch = responses({ items: [{ item: track }, { track }], next: null });
    expect((await readPlaylist()).songs).toHaveLength(2);
    expect(fetch.mock.calls[0]?.[0]).toBe(
      'https://api.spotify.com/v1/playlists/playlist/items?limit=50',
    );
  });
  it('never sends bearer credentials to an external pagination host', async () => {
    const fetch = responses({ items: [{ item: track }], next: 'https://attacker.example/steal' });
    await expect(readPlaylist()).rejects.toThrow('Invalid Spotify pagination origin');
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('filters null playlists', async () => {
    responses({ items: [null, { id: 'p', name: 'Playlist', items: { total: 42 } }], next: null });
    expect(await listPlaylists('token')).toHaveLength(1);
  });
  it('waits out a rate limit, giving each attempt its own timeout', async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(limited('2'))
      .mockResolvedValueOnce(json({ ok: true }));
    vi.stubGlobal('fetch', fetch);
    const answer = spotifyGet('token', '/me', Date.now() + 35_000);
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(answer).resolves.toEqual({ ok: true });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(timeout.mock.calls).toEqual([[10_000], [10_000]]);
  });
  it('reports a rate limit it cannot wait out', async () => {
    const fetch = vi.fn().mockResolvedValue(limited('600'));
    vi.stubGlobal('fetch', fetch);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await expect(spotifyGet('token', '/me', Date.now() + 35_000)).rejects.toThrow(
      'Retry in 600 seconds',
    );
    expect(fetch).toHaveBeenCalledOnce();
  });
  it('starts no request once the deadline has passed', async () => {
    const fetch = responses();
    await expect(spotifyGet('token', '/me', Date.now())).rejects.toThrow('took too long');
    expect(fetch).not.toHaveBeenCalled();
  });
  it('gives a page read eight seconds, shared by the pages of a listing', async () => {
    vi.useFakeTimers();
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const fetch = vi.fn().mockImplementationOnce(() => {
      vi.advanceTimersByTime(8_000);
      return Promise.resolve(json({ items: [], next: 'https://api.spotify.com/v1/next' }));
    });
    vi.stubGlobal('fetch', fetch);
    await expect(listPlaylists('token')).rejects.toThrow('took too long');
    expect(fetch).toHaveBeenCalledOnce();
    expect(timeout.mock.calls).toEqual([[8_000]]);
  });
  it.each([
    [new DOMException('aborted', 'TimeoutError'), 'took too long'],
    [new TypeError('fetch failed'), 'Could not reach Spotify'],
  ])('turns a request with no answer into an upstream error', async (failure, message) => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(failure));
    await expect(spotifyGet('token', '/me')).rejects.toMatchObject({
      statusCode: 502,
      message: expect.stringContaining(message) as string,
    });
  });
  it('keeps an unreadable body out of the error', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('private-token-secret')));
    const error = await spotifyGet('token', '/me').catch((e: unknown) => e as Error);
    expect(error).toMatchObject({ statusCode: 502 });
    expect((error as Error).cause).toBeUndefined();
    expect((error as Error).message).not.toContain('private-token');
  });
});
