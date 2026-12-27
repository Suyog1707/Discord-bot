import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { DashboardNav, LibraryTabs, MobileNav } from './dashboard-nav';

const mocks = vi.hoisted(() => ({ pathname: vi.fn<() => string>() }));
vi.mock('next/navigation', () => ({ usePathname: mocks.pathname }));

beforeEach(() => {
  mocks.pathname.mockReturnValue('/dashboard');
});

const current = () =>
  screen
    .getAllByRole('link')
    .filter((link) => link.getAttribute('aria-current') === 'page')
    .map((link) => link.textContent);

describe('DashboardNav', () => {
  it('names every link, also for the icon-only sidebar', () => {
    render(<DashboardNav />);
    for (const name of [
      'Overview',
      'Servers',
      'Playlists',
      'Favorites',
      'Disliked',
      'History',
      'Analytics',
      'Settings',
    ]) {
      expect(screen.getByRole('link', { name })).toHaveAttribute('title', name);
    }
    expect(screen.getByRole('link', { name: 'Disliked' })).toHaveAttribute(
      'href',
      '/dashboard/dislikes',
    );
  });

  it('marks the current page, including a nested one', () => {
    mocks.pathname.mockReturnValue('/dashboard/playlists/abc');
    render(<DashboardNav />);
    expect(current()).toEqual(['Playlists']);
  });

  it('does not keep Overview active on other pages', () => {
    mocks.pathname.mockReturnValue('/dashboard/history');
    render(<DashboardNav />);
    expect(current()).toEqual(['History']);
  });
});

describe('MobileNav', () => {
  it('marks Library on any library page', () => {
    mocks.pathname.mockReturnValue('/dashboard/dislikes');
    render(<MobileNav />);
    const nav = screen.getByRole('navigation', { name: 'Main' });
    expect(within(nav).getAllByRole('link')).toHaveLength(5);
    expect(current()).toEqual(['Library']);
  });
});

describe('LibraryTabs', () => {
  it('lists the library pages and marks the current one', () => {
    mocks.pathname.mockReturnValue('/dashboard/favorites');
    render(<LibraryTabs />);
    const nav = screen.getByRole('navigation', { name: 'Library' });
    expect(within(nav).getAllByRole('link')).toHaveLength(4);
    expect(screen.getByRole('link', { name: 'Disliked' })).toBeInTheDocument();
    expect(current()).toEqual(['Favorites']);
  });

  it.each(['/dashboard', '/dashboard/settings', '/dashboard/playlists/abc'])(
    'stays away from %s',
    (pathname) => {
      mocks.pathname.mockReturnValue(pathname);
      const { container } = render(<LibraryTabs />);
      expect(container).toBeEmptyDOMElement();
    },
  );
});
