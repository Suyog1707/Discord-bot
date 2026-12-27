// @vitest-environment node
import { describe, expect, it } from 'vitest';

import type { ServerDetail, ServerRoom } from '@/lib/services/guilds';

import { roomTabs } from './rooms';

const settings = { autoplayEnabled: true, stayConnected: false } as ServerDetail['settings'];

const track = (position: number) => ({
  position,
  title: `Song ${String(position)}`,
  author: 'Artist',
  durationMs: 1000,
  uri: null,
  artworkUrl: null,
  isStream: false,
  sourceKey: null,
});

function room(name: string, over: Partial<ServerRoom> = {}): ServerRoom {
  return {
    voiceChannelId: name,
    name,
    live: false,
    paused: false,
    volume: 80,
    loopMode: 'off',
    currentIndex: 0,
    updatedAt: new Date(),
    tracks: [track(0)],
    trackCount: 1,
    ...over,
  };
}

describe('roomTabs', () => {
  it('orders playing, paused, then quiet, each by number', () => {
    const tabs = roomTabs(
      [
        room('Room 10'),
        room('Room 2'),
        room('Room 5', { live: true, paused: true }),
        room('Room 11', { live: true }),
        room('Room 3', { live: true }),
      ],
      settings,
    );
    expect(tabs.map((tab) => tab.name)).toEqual([
      'Room 3',
      'Room 11',
      'Room 5',
      'Room 2',
      'Room 10',
    ]);
  });

  it('does not make up who asked for a song or where it came from', () => {
    const [tab] = roomTabs(
      [room('Room 1', { live: true, tracks: [track(0), track(1)] })],
      settings,
    );
    const unknown = { source: '', requestedByName: '' };
    expect(tab?.initial?.current).toMatchObject(unknown);
    expect(tab?.initial?.upcoming).toMatchObject([unknown]);
  });

  it('counts what is left from the total, not from the tracks sent', () => {
    const [tab] = roomTabs(
      [
        room('Room 1', {
          live: true,
          currentIndex: 4,
          trackCount: 500,
          tracks: [track(4), track(5)],
        }),
      ],
      settings,
    );
    expect(tab?.initial?.upcomingTotal).toBe(495);
    expect(tab?.initial?.upcoming.map((entry) => entry.title)).toEqual(['Song 5']);
    expect(tab?.saved).toHaveLength(2);
  });

  it('never counts below zero', () => {
    const [tab] = roomTabs([room('Room 1', { live: true, trackCount: 0 })], settings);
    expect(tab?.initial?.upcomingTotal).toBe(0);
  });
});
