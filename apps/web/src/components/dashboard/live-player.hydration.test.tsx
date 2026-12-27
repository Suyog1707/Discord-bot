/** The server's markup and the browser's first render must agree, whatever the clock says. */
import { act } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, expect, it, vi } from 'vitest';

import type { PlayerSnapshot } from '@discord-music/shared';

import { LivePlayer } from './live-player';

vi.mock('@/lib/song-tone', () => ({ setTone: vi.fn() }));

const snapshot = {
  current: {
    identifier: '1',
    title: 'Song',
    author: 'Artist',
    uri: null,
    artworkUrl: null,
    durationMs: 202_000,
    isStream: false,
    source: 'queue',
    requestedByName: 'me',
    trackKey: 'k',
  },
  positionMs: 0,
  paused: false,
  volume: 50,
  loopMode: 'off',
  upcoming: [],
  upcomingTotal: 0,
} as unknown as PlayerSnapshot;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('hydrates with the full time left although the clock moves between calls', async () => {
  let clock = 1_000_000;
  vi.spyOn(Date, 'now').mockImplementation(() => (clock += 1));
  vi.stubGlobal(
    'EventSource',
    class {
      close = vi.fn();
    },
  );
  const player = <LivePlayer guildId="g" voiceChannelId="a" name="Room" initial={snapshot} />;
  const container = document.body.appendChild(document.createElement('div'));
  container.innerHTML = renderToString(player);
  expect(container).toHaveTextContent('-3:22');

  const onRecoverableError = vi.fn();
  const root = await act(() => hydrateRoot(container, player, { onRecoverableError }));

  expect(onRecoverableError).not.toHaveBeenCalled();
  expect(container).toHaveTextContent('-3:22');
  act(() => {
    root.unmount();
  });
  container.remove();
});
