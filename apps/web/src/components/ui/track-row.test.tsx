import { render, screen } from '@testing-library/react';
import { createRef } from 'react';
import { describe, expect, it } from 'vitest';

import { TrackListSkeleton, TrackRow } from './track-row';

describe('TrackRow', () => {
  it('shows the song, its details and a link in a new tab', () => {
    render(
      <TrackRow
        title="Midnight City"
        author="M83"
        uri="https://example.com/track"
        meta="Added by Sam"
        date="2026-09-01T12:00:00Z"
        durationMs={244_000}
        action={<button>Remove</button>}
      />,
    );
    const link = screen.getByRole('link', { name: 'Midnight City' });
    expect(link).toHaveAttribute('target', '_blank');
    expect(screen.getByRole('listitem')).toHaveTextContent('Added by Sam');
    expect(screen.getByText('1 Sep 2026')).toBeInTheDocument();
    expect(screen.getByText('4:04')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove' })).toBeInTheDocument();
    expect(screen.queryByText('Now playing')).not.toBeInTheDocument();
  });

  // jsdom has no layout, so the classes are the only thing to check.
  it('truncates on the link so no parent clips its focus outline', () => {
    render(<TrackRow title="A very long title" author="Artist" uri="https://example.com" />);
    const link = screen.getByRole('link');
    expect(link).toHaveClass('block', 'truncate');
    expect(link).not.toHaveClass('relative');
    for (let node = link.parentElement; node; node = node.parentElement) {
      expect(node).not.toHaveClass('truncate');
      expect(node).not.toHaveClass('overflow-hidden');
    }
  });

  it('says Live for a stream', () => {
    render(<TrackRow title="Radio" author="Station" durationMs={0} isStream />);
    expect(screen.getByText('Live')).toBeInTheDocument();
  });

  it.each([
    ['playing', 'Now playing'],
    ['paused', 'Paused'],
  ] as const)('names the %s state for screen readers', (state, label) => {
    render(<TrackRow lead={3} title="Song" author="Artist" state={state} />);
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(screen.queryByText('3')).not.toBeInTheDocument();
  });

  it('keeps a checkbox lead while playing', () => {
    render(
      <TrackRow
        lead={<input type="checkbox" aria-label="Select" />}
        title="Song"
        author="Artist"
        cover={null}
        state="playing"
      />,
    );
    expect(screen.getByRole('checkbox', { name: 'Select' })).toBeInTheDocument();
  });

  it('uses the YouTube thumbnail for a song without artwork', () => {
    const { container } = render(
      <TrackRow title="Song" author="Artist" uri="https://youtu.be/dQw4w9WgXcQ" cover={null} />,
    );
    expect(container.querySelector('img')).toHaveAttribute(
      'src',
      'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg',
    );
  });

  it('can be a measured div that forwards its props', () => {
    const ref = createRef<HTMLElement>();
    render(
      <TrackRow
        as="div"
        ref={ref}
        data-index={4}
        style={{ top: 12 }}
        className="absolute"
        title="Song"
        author="Artist"
      />,
    );
    expect(ref.current?.tagName).toBe('DIV');
    expect(ref.current).toHaveAttribute('data-index', '4');
    expect(ref.current).toHaveStyle({ top: '12px' });
    expect(ref.current).toHaveClass('absolute');
  });
});

describe('TrackListSkeleton', () => {
  it('draws the requested number of rows', () => {
    const { container } = render(<TrackListSkeleton rows={3} />);
    expect(container.querySelectorAll('[data-slot="track-skeleton"]')).toHaveLength(3);
  });

  it('keeps the checkbox column on a phone, but not the number column', () => {
    const lead = (kind: true | 'checkbox') =>
      render(<TrackListSkeleton rows={1} lead={kind} />).container.querySelector(
        '[data-slot="track-skeleton"] > .w-7',
      );
    expect(lead('checkbox')).not.toHaveClass('max-md:hidden');
    expect(lead(true)).toHaveClass('max-md:hidden');
  });
});
