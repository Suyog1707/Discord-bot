import { describe, expect, it } from 'vitest';

import { artworkFor } from './artwork';

describe('artworkFor', () => {
  it('prefers stored artwork', () => {
    expect(
      artworkFor({ artworkUrl: 'https://i.scdn.co/image/a', uri: 'https://youtu.be/dQw4w9WgXcQ' }),
    ).toBe('https://i.scdn.co/image/a');
  });

  it.each([
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'https://music.youtube.com/watch?list=x&v=dQw4w9WgXcQ&t=1',
    'https://youtu.be/dQw4w9WgXcQ?si=x',
  ])('derives a thumbnail from %s', (uri) => {
    expect(artworkFor({ uri })).toBe('https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg');
  });

  it.each([
    null,
    'https://open.spotify.com/track/abc',
    'https://evil.example/watch?v=dQw4w9WgXcQ',
    'https://www.youtube.com/channel/abc',
  ])('has nothing for %s', (uri) => {
    expect(artworkFor({ uri })).toBeNull();
  });
});
