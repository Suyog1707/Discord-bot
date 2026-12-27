import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PlayerSnapshot } from '@discord-music/shared';

import { MiniPlayer } from '@/components/dashboard/mini-player';
import { ServerRooms } from '@/components/dashboard/server-rooms';

import { useRoom } from './room-stream';

import type * as Toasts from '@/components/ui/toast';

const toastError = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/toast', () => ({ toast: { error: toastError } }));
vi.mock('@/lib/song-tone', () => ({ setTone: vi.fn() }));
vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useSearchParams: () => new URLSearchParams(),
}));

class FakeSource {
  static all: FakeSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((message: { data: string }) => void) | null = null;
  closed = false;
  constructor(readonly url: string) {
    FakeSource.all.push(this);
  }
  close() {
    this.closed = true;
  }
}

const track = {
  identifier: '1',
  title: 'Song',
  author: 'Artist',
  uri: null,
  artworkUrl: null,
  durationMs: 1000,
  isStream: false,
  source: 'queue',
  requestedByName: 'me',
  trackKey: 'k',
};
const snapshot = {
  current: track,
  positionMs: 0,
  paused: false,
  volume: 50,
  loopMode: 'off',
  upcoming: [],
  upcomingTotal: 0,
} as unknown as PlayerSnapshot;

/** Commands wait here until the test answers them. */
let pending: ((message: string | null) => void)[] = [];
const answer = (message: string | null, index = 0) =>
  act(async () => {
    const [resolve] = pending.splice(index, 1);
    resolve?.(message);
    await new Promise((done) => setTimeout(done));
  });

beforeEach(() => {
  pending = [];
  FakeSource.all = [];
  toastError.mockReset();
  vi.stubGlobal('EventSource', FakeSource);
  vi.stubGlobal('fetch', (url: string) => {
    const body = (data: unknown) => ({ json: () => Promise.resolve(data) });
    if (url === '/api/user/rooms') {
      const room = { guildId: 'g', guildName: 'Home', voiceChannelId: 'a', name: 'Lounge' };
      return Promise.resolve(body({ success: true, data: [{ ...room, state: snapshot }] }));
    }
    return new Promise((resolve) => {
      pending.push((message) => {
        resolve(
          body(
            message === null
              ? { success: true, data: null }
              : { success: false, error: { code: 'X', message } },
          ),
        );
      });
    });
  });
});

const skip = { action: 'skip' } as const;

const player = (name?: string, room = 'a') => renderHook(() => useRoom('g', room, snapshot, name));
const told = () => toastError.mock.calls.map(([message]) => message as string);

describe('useRoom command errors', () => {
  it.each(['send', 'dislike'] as const)(
    'tells a failed %s once, naming the room, after the player is gone',
    async (command) => {
      const { result, unmount } = player('Lounge');
      act(() => {
        if (command === 'send') result.current.send(skip);
        else result.current.dislike(track);
      });
      unmount();
      await answer('No bot there.');
      expect(told()).toEqual(['Lounge: No bot there.']);
    },
  );

  it.each(['send', 'dislike'] as const)(
    'names the old room for a late %s failure and leaves its state behind',
    async (command) => {
      const { result, rerender } = renderHook(
        ({ room, name }) => useRoom('g', room, room === 'a' ? snapshot : null, name),
        { initialProps: { room: 'a', name: 'Lounge' } },
      );
      act(() => {
        if (command === 'send') result.current.send(skip);
        else result.current.dislike(track);
      });
      rerender({ room: 'b', name: 'Study' });
      expect(result.current.state).toBeNull();
      await answer('No bot there.');
      expect(told()).toEqual(['Lounge: No bot there.']);
    },
  );

  it('uses the plain message while the player is on screen, each time', async () => {
    const { result } = player('Lounge');
    for (let round = 0; round < 2; round += 1) {
      act(() => {
        result.current.send(skip);
      });
      await answer('Same.');
    }
    expect(told()).toEqual(['Same.', 'Same.']);
  });

  it('shows two different failures that arrive together', async () => {
    const { result } = player('Lounge');
    act(() => {
      result.current.send(skip);
      result.current.send(skip);
    });
    await act(async () => {
      pending[0]?.('First.');
      pending[1]?.('Second.');
      await new Promise((done) => setTimeout(done));
    });
    expect(told().sort()).toEqual(['First.', 'Second.']);
  });

  it('has room on screen for both of two failures', async () => {
    const actual = await vi.importActual<typeof Toasts>('@/components/ui/toast');
    toastError.mockImplementation(actual.toast.error);
    render(<actual.Toaster />);
    const { result } = player();
    act(() => {
      result.current.send(skip);
      result.current.send(skip);
    });
    await answer('Same.');
    await answer('Same.');
    expect(screen.getByRole('list', { name: 'Notifications' }).children).toHaveLength(2);
    act(() => {
      actual.toast.dismiss();
    });
  });

  it('shows a failure that lands just before the player goes, once', async () => {
    const { result, unmount } = player('Lounge');
    act(() => {
      result.current.send(skip);
    });
    await act(async () => {
      pending[0]?.('No bot there.');
      await new Promise((done) => setTimeout(done));
      unmount();
    });
    expect(toastError).toHaveBeenCalledOnce();
  });

  it('says nothing about a command that worked', async () => {
    const { result, unmount } = player('Lounge');
    act(() => {
      result.current.send(skip);
    });
    unmount();
    await answer(null);
    expect(toastError).not.toHaveBeenCalled();
  });

  it('tells one failure once with the page player, tile and mini player on one room', async () => {
    const rooms = [{ voiceChannelId: 'a', name: 'Lounge', initial: snapshot, saved: [] }];
    render(
      <>
        <ServerRooms guildId="g" rooms={rooms} />
        <MiniPlayer />
      </>,
    );
    await screen.findByRole('region', { name: 'Player' });
    expect(FakeSource.all).toHaveLength(1);
    const skips = screen.getAllByRole('button', { name: 'Skip' });
    expect(skips).toHaveLength(2);
    for (const [index, button] of skips.entries()) {
      fireEvent.click(button);
      await answer('No bot there.');
      expect(toastError).toHaveBeenCalledTimes(index + 1);
    }
    expect(told()).toEqual(['No bot there.', 'No bot there.']);
  });

  it('names the room the mini player left, with no other player mounted', async () => {
    const { unmount } = render(<MiniPlayer />);
    await screen.findByRole('region', { name: 'Player' });
    fireEvent.click(screen.getByRole('button', { name: 'Skip' }));
    unmount();
    await answer('No bot there.');
    expect(told()).toEqual(['Lounge: No bot there.']);
  });
});

describe('useRoom streams', () => {
  it('shares one stream per room and closes it when unused', () => {
    const first = renderHook(() => useRoom('g', 'a', null));
    const second = renderHook(() => useRoom('g', 'a', null));
    expect(FakeSource.all).toHaveLength(1);
    first.unmount();
    expect(FakeSource.all[0]?.closed).toBe(false);
    second.unmount();
    expect(FakeSource.all[0]?.closed).toBe(true);
  });
});
