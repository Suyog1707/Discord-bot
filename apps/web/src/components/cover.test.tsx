import { fireEvent, render } from '@testing-library/react';
import { describe, expect, it } from 'vitest';

import { Cover } from './cover';

const art = (code: string, hash = 'abc123') => `https://i.scdn.co/image/ab67616d${code}${hash}`;
const THUMB = 'https://i.ytimg.com/vi/dQw4w9WgXcQ/mqdefault.jpg';

const image = (container: HTMLElement) => container.querySelector('img');
const placeholder = (container: HTMLElement) =>
  container.querySelector('[data-slot="cover-placeholder"]');

function fail(container: HTMLElement) {
  const img = image(container);
  if (!img) throw new Error('no picture to fail');
  fireEvent.error(img);
}

describe('Cover', () => {
  it('moves through the sources, then shows the placeholder', () => {
    const { container } = render(
      <Cover url={art('0000b273')} uri="https://youtu.be/dQw4w9WgXcQ" />,
    );
    for (const source of [art('00001e02'), art('0000b273'), THUMB]) {
      expect(image(container)).toHaveAttribute('src', source);
      expect(placeholder(container)).toBeNull();
      fail(container);
    }
    expect(image(container)).toBeNull();
    expect(placeholder(container)).toBeInTheDocument();
  });

  it('starts from the first source again for a new song', () => {
    const { container, rerender } = render(<Cover url={art('0000b273')} />);
    fail(container);
    fail(container);
    rerender(<Cover url={art('0000b273', 'def456')} />);
    expect(image(container)).toHaveAttribute('src', art('00001e02', 'def456'));
    rerender(<Cover url={art('0000b273')} />);
    expect(image(container)).toHaveAttribute('src', art('00001e02'));
  });

  it('shows the placeholder when there is no picture', () => {
    const { container } = render(<Cover url={null} />);
    expect(image(container)).toBeNull();
    expect(placeholder(container)).toBeInTheDocument();
    expect(container.firstChild).toHaveAttribute('aria-hidden', 'true');
  });

  it('hands the whole square to the fallback after the last source fails', () => {
    const { container } = render(
      <Cover url="https://example.com/a.jpg" fallback={<b>Four covers</b>} />,
    );
    expect(container).not.toHaveTextContent('Four covers');
    fail(container);
    expect(container.innerHTML).toBe('<b>Four covers</b>');
  });

  it.each([
    [undefined, '300', '00001e02'],
    ['small', '64', '00004851'],
  ] as const)('loads lazily at size %s', (size, pixels, code) => {
    const { container } = render(<Cover url={art('0000b273')} size={size} />);
    expect(image(container)).toHaveAttribute('src', art(code));
    expect(image(container)).toHaveAttribute('width', pixels);
    expect(image(container)).toHaveAttribute('height', pixels);
    expect(image(container)).toHaveAttribute('loading', 'lazy');
    expect(image(container)).toHaveAttribute('alt', '');
  });
});
