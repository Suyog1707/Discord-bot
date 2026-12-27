import { fireEvent, render, screen } from '@testing-library/react';
import type { AnchorHTMLAttributes } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { AppLink } from './app-link';

// The real Link does not expose `prefetch`, so show it on the anchor.
vi.mock('next/link', () => ({
  default: ({
    prefetch,
    href,
    ...props
  }: AnchorHTMLAttributes<HTMLAnchorElement> & { prefetch?: boolean | null; href: string }) => (
    <a {...props} href={href} data-prefetch={String(prefetch)} />
  ),
  useLinkStatus: () => ({ pending: false }),
}));

const link = () => screen.getByRole('link', { name: 'Go' });

describe('AppLink', () => {
  it.each([
    ['hover', fireEvent.mouseEnter],
    ['focus', fireEvent.focus],
  ])('loads the page only after %s', (_, intend) => {
    render(<AppLink href="/a">Go</AppLink>);
    expect(link()).toHaveAttribute('data-prefetch', 'false');
    intend(link());
    expect(link()).toHaveAttribute('data-prefetch', 'null');
  });

  it.each([true, false])('keeps prefetch={%s} for after the intent', (prefetch) => {
    render(
      <AppLink href="/a" prefetch={prefetch}>
        Go
      </AppLink>,
    );
    expect(link()).toHaveAttribute('data-prefetch', 'false');
    fireEvent.mouseEnter(link());
    expect(link()).toHaveAttribute('data-prefetch', String(prefetch));
  });

  it("still calls the caller's handlers", () => {
    const onMouseEnter = vi.fn();
    const onFocus = vi.fn();
    render(
      <AppLink href="/a" onMouseEnter={onMouseEnter} onFocus={onFocus}>
        Go
      </AppLink>,
    );
    fireEvent.mouseEnter(link());
    fireEvent.focus(link());
    expect(onMouseEnter).toHaveBeenCalledOnce();
    expect(onFocus).toHaveBeenCalledOnce();
  });
});
