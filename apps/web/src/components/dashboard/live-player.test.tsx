import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LivePlayer } from './live-player';

const mocks = vi.hoisted(() => ({
  send: vi.fn(),
  volume: 150,
  accept: true,
  uri: null as string | null,
  source: 'youtube',
  requestedByName: 'me',
}));

vi.mock('@/lib/player/room-stream', () => ({
  useRoom: () => ({
    state: {
      current: {
        title: 'Song',
        author: 'Artist',
        uri: mocks.uri,
        artworkUrl: null,
        isStream: false,
        durationMs: 1000,
        source: mocks.source,
        requestedByName: mocks.requestedByName,
      },
      volume: mocks.volume,
      paused: false,
      loopMode: 'off',
      upcoming: [],
      upcomingTotal: 0,
    },
    live: true,
    positionMs: 0,
    send: mocks.send,
    dislike: vi.fn(),
  }),
}));
vi.mock('@/lib/song-tone', () => ({ setTone: vi.fn() }));

const player = () => <LivePlayer guildId="g" voiceChannelId="v" name="Room 1" initial={null} />;
const slider = () => screen.getByRole('slider', { name: 'Volume percent' });

beforeEach(() => {
  mocks.send.mockReset();
  mocks.send.mockImplementation(() => Promise.resolve(mocks.accept));
  mocks.accept = true;
  mocks.volume = 150;
  mocks.uri = null;
});

describe('LivePlayer', () => {
  it('sends the volume once, when let go, and follows the bot afterwards', () => {
    const { rerender } = render(player());
    expect(slider()).toHaveAttribute('max', '200');
    fireEvent.change(slider(), { target: { value: '120' } });
    fireEvent.change(slider(), { target: { value: '90' } });
    expect(mocks.send).not.toHaveBeenCalled();
    fireEvent.pointerUp(slider());
    fireEvent.blur(slider());
    expect(mocks.send.mock.calls).toEqual([[{ action: 'volume', volume: 90 }]]);
    // Applied; after that, somebody else's change shows.
    for (const level of [90, 40]) {
      mocks.volume = level;
      rerender(player());
      expect(slider()).toHaveValue(String(level));
    }
  });

  it('shows the source and who asked only once they are known', () => {
    mocks.source = '';
    mocks.requestedByName = '';
    const { rerender } = render(player());
    expect(screen.queryByText(/Requested by/)).not.toBeInTheDocument();
    mocks.source = 'youtube';
    mocks.requestedByName = 'me';
    rerender(player());
    expect(screen.getByText('youtube')).toBeInTheDocument();
    expect(screen.getByText('Requested by me')).toBeInTheDocument();
  });

  it('shows the YouTube thumbnail of a song without artwork', () => {
    mocks.uri = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
    const { container } = render(player());
    expect(container.querySelector('img')?.getAttribute('src')).toContain('dQw4w9WgXcQ');
  });

  it('gives the title link a touch area the clamp cannot cut', () => {
    mocks.uri = 'https://open.spotify.com/track/1';
    render(player());
    const link = screen.getByRole('link', { name: 'Song' });
    expect(link).toHaveClass('after:absolute', 'after:inset-0', 'line-clamp-3');
    expect(link).not.toHaveClass('relative');
    expect(link.parentElement).toHaveClass('relative', 'min-h-11');
    expect(link.parentElement).not.toHaveClass('line-clamp-3');
  });

  it('names the dislike button as the mini player does', () => {
    render(player());
    expect(
      screen.getByRole('button', { name: 'Dislike: never recommend this song to me again' }),
    ).toBeInTheDocument();
  });

  it('lets a long room name wrap', () => {
    render(<LivePlayer guildId="g" voiceChannelId="v" name={'x'.repeat(100)} initial={null} />);
    expect(screen.getByText(/Live in x+/)).toHaveClass('min-w-0', 'break-words');
  });
});

describe('volume that does not take', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const drag = (value: number) => {
    fireEvent.change(slider(), { target: { value: String(value) } });
    fireEvent.pointerUp(slider());
  };
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

  it('returns at once when the command is refused', async () => {
    mocks.accept = false;
    render(player());
    await act(async () => {
      drag(90);
      await Promise.resolve();
    });
    expect(slider()).toHaveValue('150');
  });

  it('returns after six seconds without a change', async () => {
    vi.useFakeTimers();
    render(player());
    drag(90);
    await pass(5_900);
    expect(slider()).toHaveValue('90');
    await pass(100);
    expect(slider()).toHaveValue('150');
  });

  it('leaves a newer move alone when an older command answers or times out', async () => {
    vi.useFakeTimers();
    let answer: (accepted: boolean) => void = () => undefined;
    mocks.send.mockImplementationOnce(
      () =>
        new Promise<boolean>((resolve) => {
          answer = resolve;
        }),
    );
    render(player());
    drag(90);
    fireEvent.change(slider(), { target: { value: '60' } });
    await act(async () => {
      answer(false);
      await Promise.resolve();
    });
    expect(slider()).toHaveValue('60');
    fireEvent.pointerUp(slider());
    await pass(3_000);
    fireEvent.change(slider(), { target: { value: '30' } });
    await pass(10_000);
    expect(slider()).toHaveValue('30');
  });

  it('clears its timer when the player goes', async () => {
    vi.useFakeTimers();
    const { unmount } = render(player());
    drag(90);
    await pass(0);
    expect(vi.getTimerCount()).toBe(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('volume while the bot is catching up', () => {
  afterEach(() => {
    vi.useRealTimers();
  });
  const move = (value: number) => fireEvent.change(slider(), { target: { value: String(value) } });
  const letGo = () => fireEvent.pointerUp(slider());
  const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));
  const sent = () =>
    mocks.send.mock.calls.map(([command]) => (command as { volume: number }).volume);

  function start(volume: number) {
    vi.useFakeTimers();
    mocks.volume = volume;
    const { rerender } = render(player());
    return async (level: number) => {
      mocks.volume = level;
      rerender(player());
      await pass(0);
    };
  }

  it('keeps a held drag when an older change is applied, and sends it on release', async () => {
    const bot = start(80);
    move(150);
    letGo();
    await pass(0);
    move(120);
    await bot(150);
    expect(slider()).toHaveValue('120');
    letGo();
    expect(sent()).toEqual([150, 120]);
  });

  const tap = () => {
    move(Number((slider() as HTMLInputElement).value) + 1);
    fireEvent.keyUp(slider());
  };

  it('counts arrow presses, however late the events are', async () => {
    const bot = start(80);
    for (let press = 1; press <= 8; press += 1) {
      tap();
      await pass(300);
      if (press > 2) await bot(78 + press);
    }
    expect(sent().at(-1)).toBe(88);
    await bot(87);
    expect(slider()).toHaveValue('88');
    await bot(88);
    expect(slider()).toHaveValue('88');
    await bot(30);
    expect(slider()).toHaveValue('30');
  });

  it('sends many quick arrow presses as one command, far below the limit', async () => {
    start(80);
    for (let press = 1; press <= 60; press += 1) {
      tap();
      await pass(100);
    }
    expect(slider()).toHaveValue('140');
    expect(sent()).toEqual([]);
    await pass(300);
    expect(sent()).toEqual([140]);
  });

  it('still sends quick presses when focus or the page is left at once', () => {
    start(80);
    tap();
    fireEvent.blur(slider());
    expect(sent()).toEqual([81]);
    tap();
    cleanup();
    expect(sent()).toEqual([81, 82]);
  });

  it('sends the original level again while another is on its way', async () => {
    const bot = start(80);
    move(150);
    letGo();
    await pass(0);
    move(80);
    letGo();
    expect(sent()).toEqual([150, 80]);
    await bot(150);
    expect(slider()).toHaveValue('80');
    await bot(80);
    await bot(60);
    expect(slider()).toHaveValue('60');
  });

  it('sends a drag that ends where it began after the real level moved', async () => {
    const bot = start(80);
    move(100);
    await bot(90);
    move(80);
    letGo();
    expect(sent()).toEqual([80]);
  });

  it('shows changes by others once a drag ends on the real level', async () => {
    const bot = start(80);
    move(100);
    move(80);
    letGo();
    expect(sent()).toEqual([]);
    await bot(40);
    expect(slider()).toHaveValue('40');
  });

  it('does not let the six seconds of one change reset the next drag', async () => {
    start(80);
    move(150);
    letGo();
    await pass(1_000);
    move(120);
    await pass(10_000);
    expect(slider()).toHaveValue('120');
    letGo();
    expect(sent()).toEqual([150, 120]);
  });
});
