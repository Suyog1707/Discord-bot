import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import DashboardOverviewPage from './page';

const mocks = vi.hoisted(() => ({ data: vi.fn() }));

vi.mock('@/lib/data', () => ({ data: mocks.data }));
vi.mock('@/lib/load-page', () => ({
  loadPage: (_path: string, load: () => Promise<unknown>) => load(),
}));

const empty = {
  profile: { globalName: 'Sam', username: 'sam', playlistCount: 0 },
  servers: [],
  rooms: [],
  recent: [],
  playlists: [],
};

const song = (index: number) => ({
  id: String(index),
  title: `Song ${String(index)}`,
  author: 'A',
  uri: null,
  artworkUrl: null,
  playedAt: new Date('2026-12-23T12:00:00Z'),
});

async function open(overrides: Record<string, unknown> = {}) {
  mocks.data.mockResolvedValue({ ...empty, ...overrides });
  render(await DashboardOverviewPage());
}

beforeEach(() => {
  mocks.data.mockReset();
});

describe('DashboardOverviewPage', () => {
  it('shows recent songs and playlist shortcuts from one data call', async () => {
    await open({
      servers: [{ discordId: '1', name: 'My server', botPresent: true }],
      recent: Array.from({ length: 7 }, (_, index) => song(index)),
      playlists: [{ id: 'p1', name: 'Mix', trackCount: 1, tracks: [] }],
    });
    expect(mocks.data.mock.calls).toEqual([['getOverviewPage']]);
    expect(screen.getByRole('heading', { name: 'Welcome back, Sam' })).toBeInTheDocument();
    expect(screen.getByText('Song 5')).toBeInTheDocument();
    expect(screen.queryByText('Song 6')).toBeNull();
    expect(screen.getByRole('link', { name: 'See all: Recently played' })).toHaveAttribute(
      'href',
      '/dashboard/history',
    );
    expect(screen.getByRole('link', { name: 'See all: Your playlists' })).toHaveAttribute(
      'href',
      '/dashboard/playlists',
    );
    const shortcut = screen.getByRole('link', { name: /Mix/u });
    expect(shortcut).toHaveAttribute('href', '/dashboard/playlists/p1');
    expect(within(shortcut).getByText('1 song')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'My server' })).toBeInTheDocument();
  });

  it('explains what to do with no history and no playlists', async () => {
    await open();
    expect(screen.getByText('Nothing played yet')).toBeInTheDocument();
    expect(screen.getAllByText('/play')).toHaveLength(2);
    expect(screen.getByRole('link', { name: 'Go to Playlists' })).toHaveAttribute(
      'href',
      '/dashboard/playlists',
    );
    expect(screen.queryByRole('link', { name: /See all/u })).toBeNull();
  });
});
