import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PlayerSnapshot } from '@discord-music/shared';

import { MiniPlayer } from './mini-player';

const mocks = vi.hoisted(() => ({
  error: null as string | null,
  dislike: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/lib/player/room-stream', () => ({
  useRoom: (_guild: string, _room: string, state: PlayerSnapshot) => ({
    state,
    live: true,
    positionMs: 0,
    error: mocks.error,
    send: vi.fn(),
    dislike: mocks.dislike,
  }),
}));
vi.mock('@/components/ui/toast', () => ({ toast: { error: mocks.toastError } }));

const track = (title: string) => ({
  title,
  author: 'M83',
  uri: 'https://open.spotify.com/track/1',
  artworkUrl: `https://i.scdn.co/image/ab67616d0000b273${'a'.repeat(24)}`,
  durationMs: 200_000,
  isStream: false,
  trackKey: title,
});
const room = (voiceChannelId: string, name: string, title: string) => ({
  guildId: '1',
  guildName: 'Home',
  voiceChannelId,
  name,
  state: { current: track(title), paused: false },
});
const lounge = room('10', 'Lounge', 'Midnight City');
const study = room('11', 'Study', 'Outro');

const serve = (rooms: unknown[]) => {
  vi.stubGlobal('fetch', () =>
    Promise.resolve({ json: () => Promise.resolve({ success: true, data: rooms }) }),
  );
};

beforeAll(() => {
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.scrollIntoView = () => undefined;
});

beforeEach(() => {
  mocks.error = null;
  mocks.dislike.mockClear();
  mocks.toastError.mockClear();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    },
  );
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    },
  );
});

describe('MiniPlayer', () => {
  it('names its controls and loads the small cover', async () => {
    serve([lounge]);
    const { container } = render(<MiniPlayer />);
    expect(await screen.findByRole('link', { name: /Midnight City/ })).toHaveAttribute(
      'href',
      '/dashboard/servers/1?room=10',
    );
    for (const name of ['Previous', 'Pause', 'Skip']) {
      expect(screen.getByRole('button', { name })).toBeInTheDocument();
    }
    expect(container.querySelector('img')).toHaveAttribute(
      'src',
      `https://i.scdn.co/image/ab67616d00004851${'a'.repeat(24)}`,
    );
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  });

  it('dislikes the current song', async () => {
    serve([lounge]);
    render(<MiniPlayer />);
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'Dislike: never recommend this song to me again',
      }),
    );
    expect(mocks.dislike).toHaveBeenCalledWith(lounge.state.current);
  });

  it('switches to the chosen room', async () => {
    serve([lounge, study]);
    render(<MiniPlayer />);
    const picker = await screen.findByRole('combobox', { name: 'Room to control' });
    fireEvent.keyDown(picker, { key: 'Enter' });
    fireEvent.keyDown(screen.getByRole('option', { name: 'Study, Home' }), { key: 'Enter' });
    expect(screen.getByRole('link', { name: /Outro/ })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Room to control' })).toHaveTextContent(
      'Study, Home',
    );
  });

  it('toasts a failed command and keeps the artist and room', async () => {
    mocks.error = 'No bot answered';
    serve([lounge]);
    render(<MiniPlayer />);
    expect(await screen.findByText('M83, Lounge')).toBeInTheDocument();
    await waitFor(() => {
      expect(mocks.toastError).toHaveBeenCalledExactlyOnceWith('No bot answered');
    });
  });
});
