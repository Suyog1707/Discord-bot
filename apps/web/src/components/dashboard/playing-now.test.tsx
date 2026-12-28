import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LiveRoom } from '@/lib/services/rooms';

import { PlayingNow } from './playing-now';

vi.mock('next/navigation', () => ({
  usePathname: () => '/dashboard',
  useRouter: () => ({ push: vi.fn(), prefetch: vi.fn() }),
}));

class FakeEventSource {
  static opened: FakeEventSource[] = [];
  onmessage: ((message: { data: string }) => void) | null = null;
  close = vi.fn();
  constructor(readonly url: string) {
    FakeEventSource.opened.push(this);
  }
}

const state = (title: string | null) => ({
  current:
    title === null
      ? null
      : { title, author: 'M83', uri: null, artworkUrl: null, durationMs: 200_000, isStream: false },
  paused: false,
  positionMs: 0,
});
const room = (id: string, title: string) =>
  ({
    guildId: '1',
    guildName: 'Home',
    voiceChannelId: id,
    name: `Room ${id}`,
    state: state(title),
  }) as unknown as LiveRoom;
const send = (title: string | null) => {
  act(() => {
    FakeEventSource.opened[0]?.onmessage?.({ data: JSON.stringify({ state: state(title) }) });
  });
};

beforeEach(() => {
  FakeEventSource.opened = [];
  vi.stubGlobal('EventSource', FakeEventSource);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('PlayingNow', () => {
  it('follows the first room live and opens one stream only', () => {
    render(<PlayingNow rooms={[room('1', 'Smile'), room('2', 'Outro')]} />);
    expect(FakeEventSource.opened.map((source) => source.url)).toEqual([
      '/api/server/1/events?room=1',
    ]);
    expect(screen.getByText('Smile')).toBeVisible();

    send('From The Start');
    expect(screen.getByText('From The Start')).toBeVisible();
    expect(screen.queryByText('Smile')).toBeNull();
    expect(screen.getByText('Outro')).toBeVisible();
  });

  it('says so when the music stops, and comes back with the next song', () => {
    render(<PlayingNow rooms={[room('1', 'Smile')]} />);
    send(null);
    expect(screen.getByText('Nothing is playing')).toBeVisible();
    send('Outro');
    expect(screen.getByText('Outro')).toBeVisible();
  });

  it('opens no stream when nothing plays', () => {
    render(<PlayingNow rooms={[]} />);
    expect(screen.getByText('Nothing is playing')).toBeVisible();
    expect(FakeEventSource.opened).toHaveLength(0);
  });
});
