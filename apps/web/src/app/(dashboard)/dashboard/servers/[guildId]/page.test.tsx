import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import ServerDetailPage from './page';

const name = 'A-very-long-server-name-without-any-spaces';

vi.mock('@/lib/auth/session', () => ({
  requireUserOrRedirect: vi.fn(),
  withDiscordLink: (_path: string, run: () => unknown) => run(),
}));
vi.mock('@/lib/data', () => ({
  data: () =>
    Promise.resolve({
      discordId: '1',
      name,
      icon: null,
      settings: {},
      djUsers: [],
      rooms: [],
      players: [],
    }),
}));
vi.mock('@/components/dashboard/server-settings', () => ({ ServerSettings: () => null }));
vi.mock('@/components/dashboard/server-rooms', () => ({ ServerRooms: () => null }));
vi.mock('@/components/navigation/app-link', () => ({
  AppLink: ({ children }: { children: string }) => <span>{children}</span>,
}));

it('wraps a long server name instead of cutting it off', async () => {
  render(
    await ServerDetailPage({
      params: Promise.resolve({ guildId: '1' }),
      searchParams: Promise.resolve({}),
    }),
  );
  const title = screen.getByRole('heading', { level: 1, name });
  expect(title).toHaveClass('break-words');
  expect(title).not.toHaveClass('truncate');
});
