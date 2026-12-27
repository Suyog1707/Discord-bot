import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { PlayerSnapshot } from '@discord-music/shared';

import { ServerRooms, type RoomTab } from './server-rooms';

const mocks = vi.hoisted(() => ({ states: new Map<string, unknown>() }));

vi.mock('@/lib/player/room-stream', () => ({
  useRoom: (_guild: string, id: string, initial: unknown) => ({
    state: mocks.states.has(id) ? mocks.states.get(id) : initial,
  }),
}));
vi.mock('./live-player', () => ({
  LivePlayer: ({ name, initial }: { name: string; initial: PlayerSnapshot | null }) => (
    <p>
      Player for {name}
      <span data-testid="seed">{initial?.current?.title ?? 'nothing'}</span>
    </p>
  ),
}));

const snapshot = (title: string, paused = false) =>
  ({ paused, current: { title }, upcoming: [] }) as unknown as PlayerSnapshot;

const rooms: RoomTab[] = [
  { voiceChannelId: 'a', name: 'Room 2', initial: snapshot('First'), saved: [] },
  { voiceChannelId: 'b', name: 'Room 1', initial: null, saved: [] },
];

const tiles = () =>
  within(screen.getByRole('group', { name: 'Voice rooms' })).getAllByRole('button');

beforeEach(() => {
  mocks.states.clear();
});

describe('ServerRooms', () => {
  it('shows every room in the given order with the playing one pressed', () => {
    render(<ServerRooms guildId="g" rooms={rooms} />);
    expect(tiles().map((tile) => tile.textContent)).toEqual(['Room 2First', 'Room 1Quiet']);
    expect(tiles()[0]).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Player for Room 2')).toBeInTheDocument();
  });

  it('selects a room, remembers it in the address and keeps the order', () => {
    const replace = vi.spyOn(window.history, 'replaceState');
    render(<ServerRooms guildId="g" rooms={rooms} />);
    const quiet = tiles()[1]!;
    act(() => {
      fireEvent.click(quiet);
    });
    expect(replace).toHaveBeenCalledWith(null, '', '?room=b');
    expect(tiles()[1]).toBe(quiet);
    expect(quiet).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Player for Room 1')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open in Discord' })).toHaveAttribute(
      'href',
      'https://discord.com/channels/g/b',
    );
  });

  it('lets only the selected tile follow the live state', () => {
    mocks.states.set('a', snapshot('Live song'));
    mocks.states.set('b', snapshot('Other song'));
    render(<ServerRooms guildId="g" rooms={rooms} />);
    expect(tiles()[0]).toHaveTextContent('Live song');
    expect(tiles()[1]).toHaveTextContent('Quiet');
  });

  it('keeps the last live state of a room that was left', () => {
    mocks.states.set('a', snapshot('Live song'));
    render(<ServerRooms guildId="g" rooms={rooms} />);
    fireEvent.click(tiles()[1]!);
    expect(tiles()[0]).toHaveTextContent('Live song');
    mocks.states.delete('a');
    fireEvent.click(tiles()[0]!);
    expect(tiles()[0]).toHaveTextContent('Live song');
    expect(screen.getByTestId('seed')).toHaveTextContent('Live song');
  });

  it('keeps a room that went quiet quiet', () => {
    mocks.states.set('a', null);
    render(<ServerRooms guildId="g" rooms={rooms} />);
    fireEvent.click(tiles()[1]!);
    expect(tiles()[0]).toHaveTextContent('Quiet');
    mocks.states.delete('a');
    fireEvent.click(tiles()[0]!);
    expect(screen.getByTestId('seed')).toHaveTextContent('nothing');
  });

  it('prefers refreshed page data to a remembered state, keeping the selected stream', () => {
    mocks.states.set('a', snapshot('Live song'));
    const { rerender } = render(<ServerRooms guildId="g" rooms={rooms} />);
    fireEvent.click(tiles()[1]!);
    expect(tiles()[0]).toHaveTextContent('Live song');
    rerender(
      <ServerRooms guildId="g" rooms={[{ ...rooms[0]!, initial: snapshot('Newer') }, rooms[1]!]} />,
    );
    expect(tiles()[0]).toHaveTextContent('Newer');
    expect(tiles()[1]).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps the same player when a refresh re-sorts quiet rooms', () => {
    const quiet = rooms.map((room) => ({ ...room, initial: null }));
    const { rerender } = render(<ServerRooms guildId="g" rooms={quiet} />);
    rerender(<ServerRooms guildId="g" rooms={[quiet[1]!, quiet[0]!]} />);
    expect(screen.getByText('Player for Room 2')).toBeInTheDocument();
  });
});
