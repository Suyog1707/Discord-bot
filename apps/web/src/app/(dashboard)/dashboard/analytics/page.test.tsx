import { render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AnalyticsPage from './page';

const mocks = vi.hoisted(() => ({ data: vi.fn() }));

vi.mock('@/lib/data', () => ({ data: mocks.data }));
vi.mock('@/lib/load-page', () => ({
  loadPage: (_path: string, load: () => Promise<unknown>) => load(),
}));

const analytics = {
  days: 30,
  totalPlays: 12,
  uniqueTracks: 1,
  skipRate: 0.25,
  listeningMs: (12 * 60 + 5) * 60_000,
  daily: [{ date: '2026-12-23', plays: 12 }],
  topTracks: [{ identifier: 't', title: 'Top song', author: 'A', plays: 12, artworkUrl: null }],
  recentPlays: [
    {
      id: 'r',
      title: 'Recent song',
      author: 'B',
      uri: null,
      artworkUrl: null,
      source: 'youtube',
      skipped: true,
      playedAt: new Date('2026-12-23T12:00:00Z'),
    },
  ],
};

const servers = [
  { discordId: '1', name: 'First server' },
  { discordId: '2', name: 'Second server' },
];

function answer(overrides: Record<string, unknown> = {}) {
  mocks.data.mockResolvedValue({ servers, selectedId: '2', days: 30, analytics, ...overrides });
}

async function open(params: Record<string, string> = {}) {
  render(await AnalyticsPage({ searchParams: Promise.resolve(params) }));
}

const tabs = (name: string) =>
  within(screen.getByRole('navigation', { name })).getAllByRole('link');

beforeEach(() => {
  mocks.data.mockReset();
  answer();
});

describe('AnalyticsPage', () => {
  it('asks once, falling back to 30 days and leaving an absent server out', async () => {
    await open({ days: '12' });
    expect(mocks.data.mock.calls).toEqual([['getAnalyticsPage', { days: 30 }]]);
    expect(mocks.data.mock.calls[0]?.[1]).not.toHaveProperty('guild');
  });

  it('keeps the other choice in every tab link and marks the current ones', async () => {
    answer({ days: 7 });
    await open({ guild: '2', days: '7' });
    expect(mocks.data).toHaveBeenCalledWith('getAnalyticsPage', { guild: '2', days: 7 });
    expect(tabs('Server').map((tab) => tab.getAttribute('href'))).toEqual([
      '/dashboard/analytics?guild=1&days=7',
      '/dashboard/analytics?guild=2&days=7',
    ]);
    expect(tabs('Period').map((tab) => tab.getAttribute('href'))).toEqual([
      '/dashboard/analytics?guild=2&days=7',
      '/dashboard/analytics?guild=2&days=30',
      '/dashboard/analytics?guild=2&days=90',
    ]);
    expect(tabs('Server')[1]).toHaveAttribute('aria-current', 'page');
    expect(tabs('Server')[0]).not.toHaveAttribute('aria-current');
    expect(tabs('Period')[0]).toHaveAttribute('aria-current', 'page');
    expect(screen.getByText('Listening activity over the last 7 days.')).toBeInTheDocument();
  });

  it('wraps the server tabs from sm up, one scrolling row below', async () => {
    await open();
    expect(screen.getByRole('navigation', { name: 'Server' })).toHaveClass(
      'flex-nowrap',
      'overflow-x-auto',
      'sm:flex-wrap',
    );
  });

  it('shows the figures and both lists', async () => {
    await open();
    expect(screen.getByText('12 h 5 min')).toBeInTheDocument();
    expect(screen.getByText('25%')).toBeInTheDocument();
    expect(screen.queryByText(/charted/u)).toBeNull();
    expect(screen.getByText('Top song')).toBeInTheDocument();
    expect(screen.getByText('12 plays', { selector: 'li span' })).toBeInTheDocument();
    expect(screen.getByText('Skipped')).toBeInTheDocument();
  });

  it.each([
    [0, '0 min'],
    [59_999, '0 min'],
    [45 * 60_000, '45 min'],
    [2 * 3_600_000, '2 h'],
  ])('writes %i ms of listening as "%s"', async (listeningMs, text) => {
    answer({ analytics: { ...analytics, listeningMs } });
    await open();
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it('shows an empty state when there is no server', async () => {
    answer({ servers: [], selectedId: null, analytics: null });
    await open();
    expect(screen.getByText('No activity to show')).toBeInTheDocument();
    expect(screen.queryByRole('navigation')).toBeNull();
  });

  it("keeps the tabs when one server's activity cannot be shown", async () => {
    answer({ analytics: null });
    await open();
    expect(screen.getByText("This server's activity can't be shown.")).toBeInTheDocument();
    expect(tabs('Server')).toHaveLength(2);
  });
});
