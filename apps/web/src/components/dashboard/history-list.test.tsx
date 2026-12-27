import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { HistoryList, type HistoryRow } from './history-list';
import { rowTitles, setUpList, tearDownList } from './song-list.test-utils';
import type { ChangeOutcome } from './use-song-pages';

import { Toaster } from '@/components/ui/toast';

const play = (title: string): HistoryRow => ({
  id: `id-${title}`,
  title,
  author: 'Artist',
  durationMs: 61_000,
  playedMs: 61_000,
  uri: null,
  artworkUrl: null,
  source: 'youtube',
  playedAt: '2026-01-02T12:00:00.000Z',
  completion: 1,
});

const removeEntry = vi.fn<(id: string) => Promise<ChangeOutcome>>();
const clearAll = vi.fn<() => Promise<ChangeOutcome>>();

function setup() {
  const view = (items: HistoryRow[]) => (
    <>
      <HistoryList
        initial={{ items, nextCursor: null, total: items.length }}
        initialQuery={{ q: '', sort: 'newest' }}
        removeEntry={removeEntry}
        clearAll={clearAll}
      />
      <Toaster />
    </>
  );
  const rendered = render(view([play('One'), play('Two')]));
  return {
    rerender: (items: HistoryRow[]) => {
      rendered.rerender(view(items));
    },
  };
}

const press = (name: string) => {
  fireEvent.click(screen.getByRole('button', { name }));
};
const closed = () =>
  waitFor(() => {
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

beforeEach(() => {
  setUpList('/dashboard/history');
  removeEntry.mockReset().mockResolvedValue({ status: 'done' });
  clearAll.mockReset().mockResolvedValue({ status: 'done' });
});
afterEach(tearDownList);

describe('HistoryList', () => {
  it('shows the date and length, never a clock time', () => {
    setup();
    expect(screen.getAllByText('2 Jan 2026')).toHaveLength(2);
    expect(screen.getAllByText('1:01')).toHaveLength(2);
    expect(screen.getByText('2 songs', { selector: 'p:not([role])' })).toBeInTheDocument();
  });

  it('names what removing deletes, and Cancel deletes nothing', async () => {
    setup();
    press('Remove One');
    const dialog = screen.getByRole('alertdialog', {
      name: 'Remove this song from your history?',
    });
    expect(dialog).toHaveTextContent('all your plays of "One" by Artist');
    expect(dialog).toHaveTextContent("lowers the server's play counts");
    expect(dialog).toHaveTextContent('cannot be undone');
    press('Cancel');
    await closed();
    expect(removeEntry).not.toHaveBeenCalled();
    expect(rowTitles()).toEqual(['One', 'Two']);
  });

  it('removes one song after another through the same dialog', async () => {
    setup();
    press('Remove One');
    press('Remove');
    await closed();
    expect(removeEntry).toHaveBeenLastCalledWith('id-One');
    expect(rowTitles()).toEqual(['Two']);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Remove Two' })).toHaveFocus();
    });

    press('Remove Two');
    press('Remove');
    await closed();
    expect(removeEntry).toHaveBeenLastCalledWith('id-Two');
    expect(screen.getByRole('heading', { name: 'Nothing listened to yet' })).toBeInTheDocument();
  });

  it('keeps the row and says why when removing fails', async () => {
    removeEntry.mockResolvedValue({ status: 'error', message: 'Not now.' });
    setup();
    press('Remove One');
    press('Remove');
    expect(await screen.findByText('Not now.')).toBeInTheDocument();
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
    press('Cancel');
    await closed();
    expect(rowTitles()).toEqual(['One', 'Two']);
  });

  it('keeps taking server renders after removing a row one had already dropped', async () => {
    let finish = (): void => undefined;
    removeEntry.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => {
            resolve({ status: 'done' });
          };
        }),
    );
    const { rerender } = setup();
    press('Remove One');
    press('Remove');
    rerender([play('Two')]);
    act(() => {
      finish();
    });
    await closed();
    rerender([play('New'), play('Two')]);
    expect(rowTitles()).toEqual(['New', 'Two']);
  });

  it('clears the whole history only after confirming', async () => {
    setup();
    press('Clear all');
    expect(screen.getByRole('alertdialog')).toHaveTextContent('your whole history');
    expect(screen.getByRole('alertdialog')).toHaveTextContent('cannot be undone');
    expect(clearAll).not.toHaveBeenCalled();
    press('Clear history');
    await closed();
    expect(clearAll).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('heading', { name: 'Nothing listened to yet' })).toBeInTheDocument();
    expect(screen.getAllByText('History cleared')).not.toHaveLength(0);
    await waitFor(() => {
      expect(document.activeElement?.tagName).toBe('SECTION');
    });
  });
});
