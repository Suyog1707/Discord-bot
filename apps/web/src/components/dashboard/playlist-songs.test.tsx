import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PlaylistSongs } from './playlist-songs';
import { answer, fetchMock, rowTitles, setUpList, tearDownList } from './song-list.test-utils';
import type { ChangeOutcome, TakeOutOutcome } from './use-song-pages';

import { Toaster } from '@/components/ui/toast';
import type { PlaylistTrackView } from '@/lib/services/playlist-pages';

const song = (title: string, fromSpotify = true): PlaylistTrackView => ({
  id: `id-${title}`,
  title,
  author: 'Artist',
  durationMs: 61_000,
  uri: null,
  artworkUrl: null,
  fromSpotify,
});
const songs = (count: number) =>
  Array.from({ length: count }, (_, index) => song(`Song ${String(index + 1)}`));
const page = (items: readonly PlaylistTrackView[]) => ({
  items,
  nextCursor: null,
  total: items.length,
});

const takeOut = vi.fn<(id: string) => Promise<TakeOutOutcome>>();
const restore = vi.fn<(token: string) => Promise<ChangeOutcome>>();

function setup(
  items: readonly PlaylistTrackView[],
  { fromSpotify = false, syncedAt = null as string | null } = {},
) {
  const view = (rows: readonly PlaylistTrackView[], at: string | null) => (
    <>
      <PlaylistSongs
        playlistId="p1"
        fromSpotify={fromSpotify}
        syncedAt={at}
        initial={page(rows)}
        initialQuery={{ q: '', sort: 'position' }}
        takeOut={takeOut}
        restore={restore}
      />
      <Toaster />
    </>
  );
  const rendered = render(view(items, syncedAt));
  return {
    rerender: (rows: readonly PlaylistTrackView[], at: string | null) => {
      rendered.rerender(view(rows, at));
    },
  };
}

const box = () => screen.getByRole('searchbox', { name: 'Search this playlist' });
const search = (text: string) => {
  fireEvent.change(box(), { target: { value: text } });
  fireEvent.keyDown(box(), { key: 'Enter' });
};
const press = (name: string) => {
  fireEvent.click(screen.getByRole('button', { name }));
};
const numbers = () =>
  [...document.querySelectorAll('li[data-index] > span:first-child.w-7')].map(
    (cell) => cell.textContent,
  );
/** The visible toasts, not the copies for screen readers. */
const toasts = () =>
  [...document.querySelectorAll('[data-toaster] li p')].map((line) => line.textContent);

beforeEach(() => {
  setUpList('/dashboard/playlists/p1');
  takeOut
    .mockReset()
    .mockImplementation((id) => Promise.resolve({ status: 'done', undoToken: id }));
  restore.mockReset().mockResolvedValue({ status: 'done' });
});
afterEach(tearDownList);

describe('the songs of a playlist', () => {
  it('draws only the rows near the screen', () => {
    setup(songs(400));
    expect(rowTitles().length).toBeGreaterThan(5);
    expect(rowTitles().length).toBeLessThan(40);
    expect(screen.getAllByRole('listitem')[0]).toHaveAttribute('aria-setsize', '400');
  });

  it('searches the whole playlist and numbers rows only without a search', async () => {
    fetchMock.mockImplementation(() => answer(page([song('Song 2')])));
    setup(songs(3));
    expect(numbers()).toEqual(['1', '2', '3']);
    search('two');
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/playlist/p1/tracks?q=two&limit=50');
    await waitFor(() => {
      expect(rowTitles()).toEqual(['Song 2']);
    });
    expect(numbers()).toEqual([]);
  });

  it('asks the server for another order, without row numbers', async () => {
    window.history.replaceState(null, '', '/dashboard/playlists/p1?sort=title');
    fetchMock.mockImplementation(() => answer(page(songs(2))));
    setup(songs(3));
    await waitFor(() => {
      expect(rowTitles()).toHaveLength(2);
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/playlist/p1/tracks?sort=title&limit=50');
    expect(numbers()).toEqual([]);
  });

  it('marks songs the user added only in a playlist from Spotify', () => {
    setup([song('Theirs'), song('Mine', false)], { fromSpotify: true });
    expect(screen.getAllByText('Added by you')).toHaveLength(1);
  });

  it('marks nothing in other playlists', () => {
    setup([song('Mine', false)]);
    expect(screen.queryByText('Added by you')).toBeNull();
  });

  it('starts the list over when the sync time changes, and only then', async () => {
    fetchMock.mockImplementation(() => answer({ items: songs(4).slice(3), nextCursor: null }));
    const first = '2026-01-01T00:00:00.000Z';
    const { rerender } = setup(songs(3), { fromSpotify: true, syncedAt: first });
    const list = screen.getByRole('list', { name: '' });
    rerender(songs(2), first);
    expect(screen.getByRole('list', { name: '' })).toBe(list);
    rerender([song('New')], '2026-01-02T00:00:00.000Z');
    await waitFor(() => {
      expect(rowTitles()).toEqual(['New']);
    });
    expect(screen.getByRole('list', { name: '' })).not.toBe(list);
  });
});

describe('removing a song', () => {
  it('takes it out, renumbers, moves focus, and Undo puts it back', async () => {
    setup(songs(3));
    press('Remove Song 2');
    expect(rowTitles()).toEqual(['Song 1', 'Song 3']);
    expect(numbers()).toEqual(['1', '2']);
    expect(takeOut).toHaveBeenCalledWith('id-Song 2');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Remove Song 3' })).toHaveFocus();
    });
    await waitFor(() => {
      expect(toasts()).toEqual(['Removed “Song 2”.']);
    });
    press('Undo');
    await waitFor(() => {
      expect(rowTitles()).toEqual(['Song 1', 'Song 2', 'Song 3']);
    });
    expect(restore).toHaveBeenCalledWith('id-Song 2');
  });

  it('says that a Spotify song comes back, but not for one the user added', async () => {
    setup([song('Theirs'), song('Mine', false)], { fromSpotify: true });
    press('Remove Theirs');
    await waitFor(() => {
      expect(toasts()).toEqual([
        'Removed “Theirs”. It comes back on the next re-sync if it is still on Spotify.',
      ]);
    });
    press('Remove Mine');
    await waitFor(() => {
      expect(toasts()).toEqual(['Removed “Mine”.']);
    });
  });

  it('keeps Undo for the latest removal only', async () => {
    setup(songs(3));
    press('Remove Song 1');
    await waitFor(() => {
      expect(toasts()).toHaveLength(1);
    });
    press('Remove Song 2');
    await waitFor(() => {
      expect(toasts()).toEqual(['Removed “Song 2”.']);
    });
    expect(screen.getAllByRole('button', { name: 'Undo' })).toHaveLength(1);
  });

  it('drops a repeated Undo once another song is removed', async () => {
    restore.mockRejectedValue(new Error('offline'));
    setup(songs(3));
    press('Remove Song 1');
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(toasts()).toHaveLength(1);
      expect(toasts()[0]).toMatch(/try again/i);
    });
    expect(screen.getAllByRole('button', { name: 'Undo' })).toHaveLength(1);
    press('Remove Song 2');
    await waitFor(() => {
      expect(toasts()).toEqual(['Removed “Song 2”.']);
    });
  });

  it('keeps the earlier Undo when the next removal fails', async () => {
    setup(songs(3));
    press('Remove Song 1');
    await waitFor(() => {
      expect(toasts()).toEqual(['Removed “Song 1”.']);
    });
    takeOut.mockResolvedValue({ status: 'error', message: 'No luck.' });
    press('Remove Song 2');
    await waitFor(() => {
      expect(toasts()).toEqual(['Removed “Song 1”.', 'No luck.']);
    });
    expect(screen.getAllByRole('button', { name: 'Undo' })).toHaveLength(1);
  });

  it('keeps the newest Undo when the older removal answers last', async () => {
    const waiting: ((outcome: TakeOutOutcome) => void)[] = [];
    takeOut.mockImplementation(
      () =>
        new Promise((resolve) => {
          waiting.push(resolve);
        }),
    );
    setup(songs(3));
    press('Remove Song 1');
    press('Remove Song 2');
    await act(async () => {
      waiting[1]?.({ status: 'done', undoToken: 'b' });
      await Promise.resolve();
    });
    await act(async () => {
      waiting[0]?.({ status: 'done', undoToken: 'a' });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(toasts()).toEqual(['Removed “Song 2”.']);
    });
  });

  it('drops the Undo of a removal that was still running', async () => {
    const waiting: ((outcome: TakeOutOutcome) => void)[] = [];
    takeOut.mockImplementation(
      () =>
        new Promise((resolve) => {
          waiting.push(resolve);
        }),
    );
    setup(songs(3));
    press('Remove Song 1');
    press('Remove Song 2');
    await act(async () => {
      waiting[0]?.({ status: 'done', undoToken: 'a' });
      waiting[1]?.({ status: 'done', undoToken: 'b' });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(toasts()).toEqual(['Removed “Song 2”.']);
    });
  });
});
