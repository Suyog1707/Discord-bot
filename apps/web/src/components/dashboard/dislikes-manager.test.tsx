import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DislikesManager, type DislikeRow } from './dislikes-manager';
import { answer, fetchMock, rowTitles, setUpList, tearDownList } from './song-list.test-utils';
import type { ChangeOutcome, TakeOutOutcome } from './use-song-pages';

import { Toaster } from '@/components/ui/toast';

const song = (title: string, source = 'button'): DislikeRow => ({
  trackKey: `key-${title}`,
  title,
  author: 'Artist',
  isrc: null,
  source,
  createdAt: '2026-01-02T12:00:00.000Z',
});

const takeOut = vi.fn<(keys: string[]) => Promise<TakeOutOutcome>>();
const restore = vi.fn<(token: string) => Promise<ChangeOutcome>>();

function setup(items: readonly DislikeRow[], total = items.length) {
  render(
    <>
      <DislikesManager
        initial={{ items, nextCursor: null, total }}
        initialQuery={{ q: '', sort: 'newest' }}
        takeOut={takeOut}
        restore={restore}
      />
      <Toaster />
    </>,
  );
}

const check = (name: string) => {
  fireEvent.click(screen.getByRole('checkbox', { name }));
};

beforeEach(() => {
  setUpList('/dashboard/dislikes');
  takeOut.mockReset().mockResolvedValue({ status: 'done', undoToken: 'token' });
  restore.mockReset().mockResolvedValue({ status: 'done' });
});
afterEach(tearDownList);

describe('DislikesManager', () => {
  it('says where each dislike came from', () => {
    setup([song('A'), song('B', 'command'), song('C', 'dashboard'), song('D', 'import')]);
    for (const label of ['Player button', 'Discord command', 'Dashboard', 'import']) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    expect(screen.queryByText(/not like|rejected/iu)).toBeNull();
    expect(screen.queryByText(/capped/u)).toBeNull();
  });

  it('warns near the cap', () => {
    setup([song('A')], 460);
    expect(screen.getByText(/capped at 500/u)).toBeInTheDocument();
  });

  it('shows an empty state', () => {
    setup([]);
    expect(screen.getByRole('heading', { name: 'Nothing disliked yet' })).toBeInTheDocument();
  });

  it('removes all selected songs and restores them', async () => {
    setup([song('A'), song('B')]);
    check('Select all loaded songs');
    fireEvent.click(screen.getByRole('button', { name: 'Remove selected (2)' }));
    expect(takeOut).toHaveBeenCalledWith(['key-A', 'key-B']);
    expect(rowTitles()).toEqual([]);
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(rowTitles()).toEqual(['A', 'B']);
    });
    expect(screen.queryByRole('button', { name: /Remove selected/u })).toBeNull();
  });

  it('removes in chunks of 100 and undoes every chunk', async () => {
    takeOut.mockImplementation((keys) =>
      Promise.resolve({ status: 'done', undoToken: String(keys.length) }),
    );
    setup(Array.from({ length: 150 }, (_, index) => song(`S${String(index)}`)));
    check('Select all loaded songs');
    fireEvent.click(screen.getByRole('button', { name: 'Remove selected (150)' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(restore.mock.calls).toEqual([['100'], ['50']]);
    });
    expect(screen.getByText('150 songs', { selector: 'p:not([role])' })).toBeInTheDocument();
  });

  it('brings back only what a failing bulk removal did not delete', async () => {
    takeOut
      .mockResolvedValueOnce({ status: 'done', undoToken: null })
      .mockResolvedValueOnce({ status: 'error', message: 'Too fast.' });
    setup(Array.from({ length: 101 }, (_, index) => song(`S${String(index)}`)));
    check('Select all loaded songs');
    fireEvent.click(screen.getByRole('button', { name: 'Remove selected (101)' }));
    await waitFor(() => {
      expect(rowTitles()).toEqual(['S100']);
    });
    expect(screen.getAllByText('Too fast.')).not.toHaveLength(0);
    expect(screen.getAllByText('Removed 100 songs from Disliked')).not.toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('drops selections a search no longer lists', async () => {
    fetchMock.mockImplementation(() => answer({ items: [song('B')], nextCursor: null, total: 1 }));
    setup([song('A'), song('B')]);
    check('Select all loaded songs');
    const box = screen.getByRole('searchbox', { name: 'Search disliked songs' });
    fireEvent.change(box, { target: { value: 'b' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Remove selected (1)' })).toBeInTheDocument();
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/user/dislikes?q=b&limit=50');
  });

  it('puts focus in the list after removing everything by keyboard', async () => {
    setup([song('A'), song('B')]);
    check('Select all loaded songs');
    const remove = screen.getByRole('button', { name: 'Remove selected (2)' });
    remove.focus();
    fireEvent.click(remove);
    await waitFor(() => {
      expect(document.activeElement?.tagName).toBe('SECTION');
    });
  });

  it('warns again after an Undo under a search', async () => {
    fetchMock.mockImplementation(() => answer({ items: [song('A')], nextCursor: null, total: 1 }));
    setup([song('A'), song('B')], 450);
    fireEvent.click(screen.getByRole('button', { name: 'Remove B' }));
    const box = screen.getByRole('searchbox', { name: 'Search disliked songs' });
    fireEvent.change(box, { target: { value: 'a' } });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(screen.queryByText(/capped at 500/u)).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(screen.getByText(/capped at 500/u)).toBeInTheDocument();
    });
  });
});
