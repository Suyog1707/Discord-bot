import { act, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PlayerSnapshot } from '@discord-music/shared';

import { MiniPlayer } from '@/components/dashboard/mini-player';
import { ServerRooms } from '@/components/dashboard/server-rooms';

import { useRoom } from './room-stream';

import type * as Toasts from '@/components/ui/toast';

const toastError = vi.hoisted(() => vi.fn());
const toastSuccess = vi.hoisted(() => vi.fn());
vi.mock('@/components/ui/toast', () => ({
  toast: { error: toastError, success: toastSuccess },
}));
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
  toastSuccess.mockReset();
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
        if (command === 'send') void result.current.send(skip);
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
        if (command === 'send') void result.current.send(skip);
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
        void result.current.send(skip);
      });
      await answer('Same.');
    }
    expect(told()).toEqual(['Same.', 'Same.']);
  });

  it('shows two different failures that arrive together', async () => {
    const { result } = player('Lounge');
    act(() => {
      void result.current.send(skip);
      void result.current.send(skip);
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
      void result.current.send(skip);
      void result.current.send(skip);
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
      void result.current.send(skip);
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
      void result.current.send(skip);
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

const SILENT = 'The bot has not reacted. Please try again.';

describe('useRoom accepted commands', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    setVisibility('visible');
  });

  const setVisibility = (value: string) => {
    Object.defineProperty(document, 'visibilityState', { value, configurable: true });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
  };
  const source = () => FakeSource.all.at(-1)!;
  const goLive = () => {
    act(() => {
      source().onopen?.();
    });
  };
  const event = () => {
    act(() => {
      source().onmessage?.({ data: JSON.stringify({ state: snapshot }) });
    });
  };
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const reply = async (message: string | null = null) => {
    await act(async () => {
      pending.shift()?.(message);
      await vi.advanceTimersByTimeAsync(0);
    });
  };
  const accepted = async (result: { current: ReturnType<typeof useRoom> }) => {
    let answer: Promise<boolean> | undefined;
    act(() => {
      answer = result.current.send(skip);
    });
    await reply();
    return answer;
  };

  it('resolves to whether the command was accepted', async () => {
    const { result } = player();
    await expect(accepted(result)).resolves.toBe(true);
    let refused: Promise<boolean> | undefined;
    act(() => {
      refused = result.current.send(skip);
    });
    await reply('No.');
    await expect(refused).resolves.toBe(false);
  });

  it('says once, for all players of the room, that the bot has not reacted', async () => {
    const first = player();
    const second = player();
    goLive();
    await accepted(first.result);
    await pass(1_000);
    await accepted(second.result);
    await pass(4_999);
    expect(toastError).not.toHaveBeenCalled();
    await pass(1);
    await pass(20_000);
    expect(told()).toEqual([SILENT]);
  });

  it.each([
    ['an event', event],
    [
      'the stream dropping',
      () => {
        act(() => source().onerror?.());
      },
    ],
    [
      'the tab hiding',
      () => {
        setVisibility('hidden');
      },
    ],
  ])('stops waiting on %s', async (_what, happen) => {
    const { result } = player();
    goLive();
    await accepted(result);
    happen();
    await pass(10_000);
    expect(toastError).not.toHaveBeenCalled();
  });

  it.each([{ action: 'previous' }, { action: 'jump', position: 2 }] as const)(
    'does not wait after $action, which may rightly stay silent',
    async (command) => {
      const { result } = player();
      goLive();
      act(() => {
        void result.current.send(command);
      });
      await reply();
      await pass(10_000);
      expect(toastError).not.toHaveBeenCalled();
    },
  );

  it('does not wait when the bot reacted before the server answered', async () => {
    const { result } = player();
    goLive();
    act(() => {
      void result.current.send(skip);
    });
    event();
    await reply();
    await pass(10_000);
    expect(toastError).not.toHaveBeenCalled();
  });

  it('does not wait while the stream is down or once nobody follows the room', async () => {
    const down = player();
    await accepted(down.result);
    await pass(10_000);
    down.unmount();
    const gone = player();
    goLive();
    await accepted(gone.result);
    gone.unmount();
    await pass(10_000);
    expect(toastError).not.toHaveBeenCalled();
  });

  it('confirms a dislike once and waits for nothing', async () => {
    const { result } = player();
    player();
    goLive();
    act(() => {
      result.current.dislike(track);
    });
    await reply();
    await pass(10_000);
    expect(toastSuccess.mock.calls).toEqual([["Disliked. It won't be recommended to you again."]]);
    expect(toastError).not.toHaveBeenCalled();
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
