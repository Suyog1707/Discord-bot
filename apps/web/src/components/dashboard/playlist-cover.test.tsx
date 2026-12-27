import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { PlaylistCover } from './playlist-cover';

const art = (code: string, letter: string) =>
  `https://i.scdn.co/image/ab67616d${code}${letter.repeat(24)}`;
const track = (artworkUrl: string | null) => ({ artworkUrl, uri: null });
const spotify = ['a', 'b', 'c', 'd'].map((letter) => track(art('0000b273', letter)));
const sources = (container: HTMLElement) =>
  [...container.querySelectorAll('img')].map((img) => img.getAttribute('src'));

describe('PlaylistCover', () => {
  it('shows four Spotify covers as one picture, and as four if that fails', () => {
    const { container } = render(<PlaylistCover tracks={[track(null), ...spotify]} />);
    expect(sources(container)).toEqual([
      `https://mosaic.scdn.co/300/${['a', 'b', 'c', 'd']
        .map((letter) => `ab67616d00001e02${letter.repeat(24)}`)
        .join('')}`,
    ]);

    fireEvent.error(container.querySelector('img')!);
    expect(sources(container)).toEqual(['a', 'b', 'c', 'd'].map((l) => art('00001e02', l)));
  });

  it('shows four pictures when they are not all from Spotify', () => {
    const other = 'https://example.com/a.jpg';
    const { container } = render(<PlaylistCover tracks={[...spotify.slice(1), track(other)]} />);
    expect(sources(container)).toEqual([...['b', 'c', 'd'].map((l) => art('00001e02', l)), other]);
  });

  it('shows one cover when there are fewer than four', () => {
    const { container } = render(
      <PlaylistCover
        tracks={[track(null), { artworkUrl: null, uri: 'https://youtu.be/dQw4w9WgXcQ' }]}
      />,
    );
    expect(sources(container)).toEqual(['https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg']);
  });

  it('shows the placeholder when there are none', () => {
    const { container } = render(<PlaylistCover tracks={[track(null)]} />);
    expect(sources(container)).toEqual([]);
    expect(container.querySelector('[data-slot="cover-placeholder"]')).toBeInTheDocument();
  });
});
