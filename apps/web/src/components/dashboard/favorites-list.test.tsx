import {
  act,
  cleanup,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
} from '@testing-library/react';
import { StrictMode } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FavoritesList, type FavoriteRow } from './favorites-list';
import {
  answer,
  fetchMock,
  refuse,
  rowTitles,
  scrollWindow,
  setUpList,
  tearDownList,
} from './song-list.test-utils';
import {
  useSongPages,
  type ChangeOutcome,
  type SortSet,
  type TakeOutOutcome,
} from './use-song-pages';

import { ScrollToTop } from '@/components/navigation/scroll-to-top';
import { Toaster } from '@/components/ui/toast';

const song = (title: string): FavoriteRow => ({
  id: `id-${title}`,
  title,
  author: 'Artist',
  durationMs: 61_000,
  uri: null,
  artworkUrl: null,
  source: 'youtube',
  createdAt: '2026-01-02T03:04:05.000Z',
});
const songs = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => song(`Song ${String(from + index)}`));

const takeOut = vi.fn<(id: string) => Promise<TakeOutOutcome>>();
const restore = vi.fn<(token: string) => Promise<ChangeOutcome>>();

function setup(
  items: readonly FavoriteRow[],
  { nextCursor = null as string | null, total = items.length, q = '' } = {},
) {
  const view = (rows: readonly FavoriteRow[]) => (
    <>
      <FavoritesList
        initial={{ items: rows, nextCursor, total }}
        initialQuery={{ q, sort: 'newest' }}
        takeOut={takeOut}
        restore={restore}
      />
      <Toaster />
    </>
  );
  const rendered = render(view(items));
  return {
    rerender: (rows: readonly FavoriteRow[]) => {
      rendered.rerender(view(rows));
    },
  };
}

const box = () => screen.getByRole('searchbox', { name: 'Search favorites' });
const search = (text: string) => {
  fireEvent.change(box(), { target: { value: text } });
  fireEvent.keyDown(box(), { key: 'Enter' });
};
const press = (name: string) => {
  fireEvent.click(screen.getByRole('button', { name }));
};

beforeEach(() => {
  setUpList('/dashboard/favorites');
  takeOut.mockReset().mockResolvedValue({ status: 'done', undoToken: 'token' });
  restore.mockReset().mockResolvedValue({ status: 'done' });
});
afterEach(tearDownList);

describe('the song list', () => {
  it('draws only the rows near the screen', () => {
    setup(songs(1, 80));
    expect(rowTitles().length).toBeGreaterThan(5);
    expect(rowTitles().length).toBeLessThan(40);
    const first = screen.getAllByRole('listitem')[0];
    expect(first).toHaveAttribute('aria-setsize', '80');
    expect(first).toHaveAttribute('aria-posinset', '1');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fetches the next page near the end, without repeating a song', async () => {
    fetchMock.mockImplementation(() =>
      answer({ items: songs(50, 3), nextCursor: null, total: 52 }),
    );
    setup(songs(1, 50), { nextCursor: 'next', total: 52 });
    scrollWindow(50 * 60);
    await waitFor(() => {
      expect(rowTitles()).toContain('Song 52');
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/user/favorites?cursor=next&limit=50');
    expect(rowTitles().filter((title) => title === 'Song 50')).toHaveLength(1);
  });

  it('shows a failed page once, with Try again', async () => {
    fetchMock.mockImplementation(() => refuse('No luck.'));
    setup(songs(1, 5), { nextCursor: 'next', total: 6 });
    expect(await screen.findByText('No luck.')).toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fetchMock.mockImplementation(() => answer({ items: songs(6, 1), nextCursor: null }));
    press('Try again');
    await waitFor(() => {
      expect(rowTitles()).toContain('Song 6');
    });
  });

  it('searches the whole list, keeps the old rows meanwhile and writes the URL', async () => {
    const waiting: ((response: Response) => void)[] = [];
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          waiting.push(resolve);
        }),
    );
    setup(songs(1, 3));
    search('two');
    expect(window.location.search).toBe('?q=two');
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/user/favorites?q=two&limit=50');
    expect(document.querySelector('ol[aria-busy="true"]')).not.toBeNull();
    expect(rowTitles()).toContain('Song 1');

    await act(async () => {
      waiting[0]?.(await answer({ items: [song('Two')], nextCursor: null, total: 1 }));
    });
    expect(rowTitles()).toEqual(['Two']);
    expect(screen.getByText('1 song matches', { selector: 'p:not([role])' })).toBeInTheDocument();
    expect(screen.getAllByRole('status')[0]).toHaveTextContent('1 song matches');
  });

  it('ignores an answer that a newer search has overtaken', async () => {
    const waiting: ((response: Response) => void)[] = [];
    fetchMock.mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          waiting.push(resolve);
        }),
    );
    setup(songs(1, 3));
    search('old');
    search('new');
    await act(async () => {
      waiting[1]?.(await answer({ items: [song('New')], nextCursor: null, total: 1 }));
    });
    await act(async () => {
      waiting[0]?.(await answer({ items: [song('Old')], nextCursor: null, total: 1 }));
    });
    expect(rowTitles()).toEqual(['New']);
  });

  it('loads the query in the URL when it differs from what the server rendered', async () => {
    window.history.replaceState(null, '', '/dashboard/favorites?sort=title');
    fetchMock.mockImplementation(() => answer({ items: [song('A')], nextCursor: null, total: 1 }));
    setup(songs(1, 3));
    await waitFor(() => {
      expect(rowTitles()).toEqual(['A']);
    });
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/user/favorites?sort=title&limit=50');

    window.history.replaceState(null, '', '/dashboard/favorites');
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/user/favorites?limit=50');
  });

  it('offers to clear a search that found nothing', async () => {
    fetchMock.mockImplementation(() => answer({ items: [], nextCursor: null, total: 0 }));
    setup(songs(1, 3));
    search('zzz');
    expect(await screen.findByRole('heading', { name: 'No songs match' })).toBeInTheDocument();
    fetchMock.mockImplementation(() => answer({ items: songs(1, 3), nextCursor: null, total: 3 }));
    press('Clear');
    await waitFor(() => {
      expect(rowTitles()).toHaveLength(3);
    });
    expect(window.location.search).toBe('');
  });

  it('hides the toolbar for a list with nothing in it', () => {
    setup([]);
    expect(screen.getByRole('heading', { name: 'Nothing saved yet' })).toBeInTheDocument();
    expect(screen.queryByRole('searchbox')).toBeNull();
  });
});

describe('removing a favorite', () => {
  it('takes the row out at once, moves focus, and Undo puts it back in place', async () => {
    const { rerender } = setup(songs(1, 3));
    press('Remove Song 2');
    expect(rowTitles()).toEqual(['Song 1', 'Song 3']);
    expect(takeOut).toHaveBeenCalledWith('id-Song 2');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Remove Song 3' })).toHaveFocus();
    });

    // The revalidated page sends the list as the server now has it.
    rerender([song('Song 1'), song('Song 3')]);
    expect(rowTitles()).toEqual(['Song 1', 'Song 3']);

    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(rowTitles()).toEqual(['Song 1', 'Song 2', 'Song 3']);
    });
    expect(restore).toHaveBeenCalledWith('token');
    expect(await screen.findAllByText('Back in favorites')).not.toHaveLength(0);
  });

  it('keeps the order when several removals are undone', async () => {
    takeOut.mockImplementation((id) => Promise.resolve({ status: 'done', undoToken: id }));
    setup(songs(1, 4));
    press('Remove Song 2');
    press('Remove Song 3');
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Undo' })).toHaveLength(2);
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'Undo' })[0]!);
    await waitFor(() => {
      expect(rowTitles()).toEqual(['Song 1', 'Song 2', 'Song 4']);
    });
    press('Undo');
    await waitFor(() => {
      expect(rowTitles()).toEqual(['Song 1', 'Song 2', 'Song 3', 'Song 4']);
    });
    expect(restore.mock.calls).toEqual([['id-Song 2'], ['id-Song 3']]);
  });

  it('focuses the restored row after an Undo by keyboard, not by pointer', async () => {
    setup(songs(1, 3));
    press('Remove Song 2');
    const undo = await screen.findByRole('button', { name: 'Undo' });
    act(() => {
      undo.focus();
    });
    fireEvent.click(undo);
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Remove Song 2' })).toHaveFocus();
    });

    press('Remove Song 1');
    const pointer = await screen.findByRole('button', { name: 'Undo' });
    act(() => {
      pointer.focus();
    });
    fireEvent.click(pointer, { detail: 1 });
    await waitFor(() => {
      expect(rowTitles()).toHaveLength(3);
    });
    await act(() => new Promise((done) => setTimeout(done, 20)));
    expect(document.body).toHaveFocus();
  });

  it('offers Undo again when it did not go through, with focus on it', async () => {
    restore.mockResolvedValueOnce({
      status: 'error',
      message: 'Undo did not go through. Please try again.',
    });
    setup(songs(1, 2));
    press('Remove Song 1');
    const undo = await screen.findByRole('button', { name: 'Undo' });
    act(() => {
      undo.focus();
    });
    fireEvent.click(undo);
    await screen.findAllByText('Undo did not go through. Please try again.');
    expect(screen.getByRole('button', { name: 'Undo' })).toHaveFocus();
    press('Undo');
    await waitFor(() => {
      expect(rowTitles()).toEqual(['Song 1', 'Song 2']);
    });
    expect(restore.mock.calls).toEqual([['token'], ['token']]);
  });

  it('offers no further Undo once it can no longer work', async () => {
    restore.mockResolvedValue({ status: 'error', message: 'This can no longer be undone.' });
    setup(songs(1, 2));
    press('Remove Song 1');
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await screen.findAllByText('This can no longer be undone.');
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('offers no Undo without a token', async () => {
    takeOut.mockResolvedValue({ status: 'done', undoToken: null });
    setup(songs(1, 2));
    press('Remove Song 1');
    expect(await screen.findAllByText('Removed from favorites')).not.toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'Undo' })).toBeNull();
  });

  it('brings the row back when the removal fails', async () => {
    takeOut.mockRejectedValue(new Error('offline'));
    setup(songs(1, 2));
    press('Remove Song 1');
    await waitFor(() => {
      expect(rowTitles()).toEqual(['Song 1', 'Song 2']);
    });
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeInTheDocument();
  });
});

/** A click as Enter on a focused button makes it. */
const keyPress = (name: string) => {
  const button = screen.getByRole('button', { name });
  act(() => {
    button.focus();
  });
  fireEvent.click(button);
};

/** `fetch` calls held until the test answers them. */
function holdAnswers() {
  const waiting: ((response: Response) => void)[] = [];
  fetchMock.mockImplementation(
    () =>
      new Promise<Response>((resolve) => {
        waiting.push(resolve);
      }),
  );
  return async (data: unknown) => {
    await act(async () => {
      waiting.at(-1)?.(await answer(data));
    });
  };
}

const page = (items: readonly FavoriteRow[]) => ({
  items,
  nextCursor: null,
  total: items.length,
});

describe('a removal that overlaps a search', () => {
  it('does not add a song the search does not match when undone', async () => {
    const answerSearch = holdAnswers();
    setup([song('Alpha'), song('Two')]);
    search('two');
    press('Remove Alpha');
    // Deleted while the search was on its way, so it is asked for again.
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
    });
    await answerSearch({ items: [song('Two')], nextCursor: null, total: 1 });

    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(3);
    });
    await answerSearch(page([song('Two')]));
    expect(rowTitles()).toEqual(['Two']);
    expect(screen.getByText('1 song matches', { selector: 'p:not([role])' })).toBeInTheDocument();
  });

  it('does not add it either when the removal fails', async () => {
    let fail = (): void => undefined;
    takeOut.mockImplementation(
      () =>
        new Promise((_, reject) => {
          fail = () => {
            reject(new Error('offline'));
          };
        }),
    );
    const answerSearch = holdAnswers();
    setup([song('Alpha'), song('Two')]);
    search('two');
    press('Remove Alpha');
    await answerSearch({ items: [song('Two')], nextCursor: null, total: 1 });
    await act(async () => {
      fail();
      await Promise.resolve();
    });
    expect(rowTitles()).toEqual(['Two']);
    await answerSearch(page([song('Two')]));
    expect(rowTitles()).toEqual(['Two']);
  });
});

describe('keyboard focus', () => {
  it('goes to the search box after Clear', async () => {
    fetchMock.mockImplementation(() => answer(page([])));
    setup(songs(1, 3));
    search('zzz');
    await screen.findByRole('heading', { name: 'No songs match' });
    fetchMock.mockImplementation(() => answer(page(songs(1, 3))));
    keyPress('Clear');
    await waitFor(() => {
      expect(box()).toHaveFocus();
    });
  });

  it('goes to the search box after Try again on a failed search', async () => {
    fetchMock.mockImplementation(() => refuse('No.'));
    setup(songs(1, 3));
    search('a');
    await screen.findByText('No.');
    fetchMock.mockImplementation(() => answer(page(songs(1, 3))));
    keyPress('Try again');
    await waitFor(() => {
      expect(box()).toHaveFocus();
    });
  });

  it('goes to the first new row after Try again on a further page', async () => {
    fetchMock.mockImplementation(() => refuse('No.'));
    setup(songs(1, 3), { nextCursor: 'next', total: 5 });
    await screen.findByText('No.');
    fetchMock.mockImplementation(() => answer({ items: songs(4, 2), nextCursor: null }));
    keyPress('Try again');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Remove Song 4' })).toHaveFocus();
    });
  });

  it('stays put after a pointer press', async () => {
    fetchMock.mockImplementation(() => refuse('No.'));
    setup(songs(1, 3));
    search('a');
    await screen.findByText('No.');
    fetchMock.mockImplementation(() => answer(page(songs(1, 3))));
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }), { detail: 1 });
    await waitFor(() => {
      expect(screen.queryByText('No.')).toBeNull();
    });
    expect(box()).not.toHaveFocus();
  });

  it('goes to the neighbour of a removed row that was scrolled far away', async () => {
    setup(songs(1, 80));
    act(() => {
      screen.getByRole('button', { name: 'Remove Song 3' }).focus();
    });
    scrollWindow(50 * 60);
    expect(rowTitles()).toContain('Song 3');
    press('Remove Song 3');
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Remove Song 4' })).toHaveFocus();
    });
  });
});

describe('changes from elsewhere', () => {
  it('takes over a newer first page from the server', () => {
    const { rerender } = setup(songs(1, 2));
    rerender([song('New'), ...songs(1, 2)]);
    expect(rowTitles()).toEqual(['New', 'Song 1', 'Song 2']);
  });

  it('keeps further pages when the server sends a first page again', async () => {
    fetchMock.mockImplementation(() => answer({ items: songs(4, 2), nextCursor: null }));
    const { rerender } = setup(songs(1, 3), { nextCursor: 'next', total: 5 });
    await waitFor(() => {
      expect(rowTitles()).toHaveLength(5);
    });
    rerender(songs(1, 3));
    expect(rowTitles()).toHaveLength(5);
  });

  it('does not bring back a row whose removal is still running', () => {
    takeOut.mockImplementation(() => new Promise(() => undefined));
    const { rerender } = setup(songs(1, 2));
    press('Remove Song 1');
    rerender(songs(1, 2));
    expect(rowTitles()).toEqual(['Song 2']);
  });

  it('asks again when a later render still lists a removed song', async () => {
    fetchMock.mockImplementation(() => answer(page([song('Song 2')])));
    const { rerender } = setup(songs(1, 2));
    press('Remove Song 1');
    await screen.findByRole('button', { name: 'Undo' });
    rerender(songs(1, 2));
    expect(rowTitles()).toEqual(['Song 2']);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    expect(rowTitles()).toEqual(['Song 2']);
  });

  it('drops a song whose removal ends after the page was left and opened again', async () => {
    let finish = (): void => undefined;
    takeOut.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => {
            resolve({ status: 'done', undoToken: 'token' });
          };
        }),
    );
    const first = render(
      <FavoritesList
        initial={page(songs(1, 3))}
        initialQuery={{ q: '', sort: 'newest' }}
        takeOut={takeOut}
        restore={restore}
      />,
    );
    press('Remove Song 2');
    first.unmount();
    setup(songs(1, 3));
    fetchMock.mockImplementation(() => answer(page([song('Song 1'), song('Song 3')])));
    act(() => {
      finish();
    });
    await waitFor(() => {
      expect(rowTitles()).toEqual(['Song 1', 'Song 3']);
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('shows an Undo pressed after the page was left and opened again', async () => {
    const first = render(
      <>
        <FavoritesList
          initial={page(songs(1, 3))}
          initialQuery={{ q: '', sort: 'newest' }}
          takeOut={takeOut}
          restore={restore}
        />
      </>,
    );
    press('Remove Song 2');
    await act(async () => {
      await Promise.resolve();
    });
    first.unmount();
    fetchMock.mockImplementation(() => answer(page(songs(1, 3))));
    setup([song('Song 1'), song('Song 3')]);
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => {
      expect(rowTitles()).toEqual(['Song 1', 'Song 2', 'Song 3']);
    });
    expect(screen.getAllByText('Back in favorites')).not.toHaveLength(0);
  });
});

describe('before and after hydration', () => {
  const list = () => (
    <FavoritesList
      initial={page(songs(1, 50))}
      initialQuery={{ q: '', sort: 'newest' }}
      takeOut={takeOut}
      restore={restore}
    />
  );

  it('lets the server rows flow, then places them', async () => {
    const container = document.createElement('div');
    container.innerHTML = renderToString(list());
    document.body.append(container);
    expect(container.querySelectorAll('li[data-index]').length).toBeGreaterThan(10);
    expect(container.innerHTML).not.toContain('translateY');
    expect(container.innerHTML).not.toContain('absolute top-0');
    expect(container.querySelector('ol')?.style.height).toBe('');

    const onRecoverableError = vi.fn();
    const root = await act(() => hydrateRoot(container, list(), { onRecoverableError }));
    expect(onRecoverableError).not.toHaveBeenCalled();
    expect(container.querySelector('ol')?.style.height).toBe(`${String(50 * 60)}px`);
    expect(container.querySelector('li[data-index="1"]')).toHaveStyle({
      transform: 'translateY(60px)',
    });
    act(() => {
      root.unmount();
    });
    container.remove();
  });
});

describe('StrictMode', () => {
  it('does not leave a further page loading for ever', async () => {
    fetchMock.mockImplementation(() => answer({ items: songs(4, 3), nextCursor: null }));
    render(
      <StrictMode>
        <FavoritesList
          initial={{ items: songs(1, 3), nextCursor: 'next', total: 6 }}
          initialQuery={{ q: '', sort: 'newest' }}
          takeOut={takeOut}
          restore={restore}
        />
      </StrictMode>,
    );
    await waitFor(() => {
      expect(rowTitles()).toHaveLength(6);
    });
    expect(screen.queryByText(/Loading more/u)).toBeNull();
  });
});

describe('a list with sorts of its own', () => {
  const sorts: SortSet<'first' | 'last'> = {
    parse: ({ q, sort }) => ({ q: q ?? '', sort: sort === 'last' ? 'last' : 'first' }),
    defaultSort: 'first',
    options: [
      { value: 'first', label: 'First' },
      { value: 'last', label: 'Last' },
    ],
  };
  const keyOfRow = (row: FavoriteRow) => row.id;

  it('takes its options, URL and default from them', () => {
    fetchMock.mockImplementation(() => answer(page([])));
    const initial = page(songs(1, 2));
    const initialQuery = { q: '', sort: 'first' as const };
    const { result } = renderHook(() =>
      useSongPages({ endpoint: '/api/x', keyOf: keyOfRow, initial, initialQuery, sorts }),
    );
    expect(result.current.sortOptions).toBe(sorts.options);
    act(() => {
      result.current.setQuery({ sort: 'last' });
    });
    expect(window.location.search).toBe('?sort=last');
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/x?sort=last&limit=50');
    act(() => {
      result.current.setQuery({ sort: 'first' });
    });
    expect(window.location.search).toBe('');
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/x?limit=50');
  });
});

describe('a list remounted with a new key', () => {
  it('starts from the fresh songs, whatever it had loaded or removed', async () => {
    fetchMock.mockImplementation(() => answer({ items: songs(4, 2), nextCursor: null }));
    const view = (key: string, items: readonly FavoriteRow[], nextCursor: string | null) => (
      <FavoritesList
        key={key}
        initial={{ items, nextCursor, total: items.length }}
        initialQuery={{ q: '', sort: 'newest' }}
        takeOut={takeOut}
        restore={restore}
      />
    );
    const { rerender } = render(view('a', songs(1, 3), 'next'));
    await waitFor(() => {
      expect(rowTitles()).toHaveLength(5);
    });
    press('Remove Song 1');
    rerender(view('b', songs(1, 2), null));
    expect(rowTitles()).toEqual(['Song 1', 'Song 2']);
  });
});

describe('further pages that repeat songs', () => {
  it('keeps going while the cursor moves', async () => {
    fetchMock.mockImplementation((url) =>
      url.includes('cursor=a')
        ? answer({ items: songs(1, 3), nextCursor: 'b' })
        : answer({ items: songs(4, 2), nextCursor: null }),
    );
    setup(songs(1, 3), { nextCursor: 'a', total: 5 });
    await waitFor(() => {
      expect(rowTitles()).toEqual(['Song 1', 'Song 2', 'Song 3', 'Song 4', 'Song 5']);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('stops when the cursor does not move', async () => {
    fetchMock.mockImplementation(() => answer({ items: songs(1, 3), nextCursor: 'a' }));
    setup(songs(1, 3), { nextCursor: 'a', total: 6 });
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText(/Loading more/u)).toBeNull();
    expect(rowTitles()).toHaveLength(3);
  });
});

describe('a long list left and opened again', () => {
  const view = (items: readonly FavoriteRow[], total: number) => (
    <FavoritesList
      initial={{ items, nextCursor: 'next', total }}
      initialQuery={{ q: '', sort: 'newest' }}
      takeOut={takeOut}
      restore={restore}
    />
  );
  beforeEach(() => {
    // Leaving a short list forgets the one an earlier test left.
    setup([]);
    cleanup();
    window.scrollTo(0, 0);
    scrollWindow(0);
  });
  /** Loads the second page, then leaves for another page of the site. */
  const leave = async () => {
    fetchMock.mockImplementation(() => answer({ items: songs(51, 50), nextCursor: null }));
    const first = render(view(songs(1, 50), 100));
    scrollWindow(50 * 60);
    await waitFor(() => {
      expect(rowTitles()).toContain('Song 55');
    });
    first.unmount();
    window.history.replaceState(null, '', '/dashboard');
    fetchMock.mockClear();
  };
  const height = () => document.querySelector<HTMLElement>('ol[aria-busy]')?.style.height;

  it('is as long as it was at once, without asking the server', async () => {
    await leave();
    window.history.replaceState(null, '', '/dashboard/favorites');
    render(view(songs(1, 50), 100));
    expect(height()).toBe('6000px');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  /** As `leave`, after removing Song 55 there; the server answers when told to. */
  const leaveAfterRemoving = async () => {
    let finish = (): void => undefined;
    takeOut.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => {
            resolve({ status: 'done', undoToken: 'token' });
          };
        }),
    );
    fetchMock.mockImplementation(() => answer({ items: songs(51, 50), nextCursor: null }));
    const first = render(view(songs(1, 50), 100));
    scrollWindow(50 * 60);
    await waitFor(() => {
      expect(rowTitles()).toContain('Song 55');
    });
    press('Remove Song 55');
    first.unmount();
    fetchMock.mockClear();
    return () =>
      act(async () => {
        finish();
        await Promise.resolve();
      });
  };

  it.each([
    ['before', 100],
    ['after', 99],
  ])('keeps its length when Back comes %s the removal is in', async (when, total) => {
    const finish = await leaveAfterRemoving();
    if (when === 'after') await finish();
    render(view(songs(1, 50), total));
    if (when === 'before') await finish();
    expect(height()).toBe('5940px');
    scrollWindow(50 * 60);
    expect(rowTitles()).toContain('Song 56');
    expect(rowTitles()).not.toContain('Song 55');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['on the list', 'elsewhere'])('keeps its place for an Undo pressed %s', async (where) => {
    const finish = await leaveAfterRemoving();
    await finish();
    const undo = async () => {
      render(<Toaster />);
      fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
      await act(async () => {
        await Promise.resolve();
      });
    };
    if (where === 'elsewhere') {
      await undo();
      render(view(songs(1, 50), 100));
    } else {
      render(view(songs(1, 50), 99));
      await undo();
    }
    expect(height()).toBe('6000px');
    scrollWindow(50 * 60);
    expect(rowTitles()).toContain('Song 55');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('goes back to its place after Back, when the page had to load again', async () => {
    await leave();
    const scrollTo = vi.fn();
    vi.stubGlobal('scrollTo', scrollTo);
    const byLink = render(view(songs(1, 50), 100));
    const toPlace = { top: 3000, left: 0, behavior: 'instant' };
    expect(scrollTo).not.toHaveBeenCalledWith(toPlace);
    scrollWindow(50 * 60);
    byLink.unmount();

    render(<ScrollToTop />);
    act(() => {
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    render(view(songs(1, 50), 100));
    expect(scrollTo).toHaveBeenCalledWith(toPlace);
  });

  it('starts over when the server has other songs, so a removed one stays away', async () => {
    await leave();
    render(view(songs(1, 50), 99));
    expect(height()).toBe('3000px');
  });

  it('keeps its search, and does not bring it to a visit by link', async () => {
    fetchMock.mockImplementation((url) =>
      url.includes('cursor')
        ? answer({ items: songs(51, 50), nextCursor: null })
        : answer({ items: songs(1, 50), nextCursor: 'more', total: 100 }),
    );
    const first = render(view(songs(1, 50), 200));
    search('song');
    await waitFor(() => {
      expect(screen.getByText('100 songs match', { selector: 'p:not([role])' })).toBeVisible();
    });
    scrollWindow(50 * 60);
    await waitFor(() => {
      expect(rowTitles()).toContain('Song 55');
    });
    first.unmount();
    fetchMock.mockClear();
    // Back: the address has the search, the server's render does not.
    const back = render(view(songs(1, 50), 200));
    expect(box()).toHaveValue('song');
    expect(height()).toBe('6000px');
    expect(fetchMock).not.toHaveBeenCalled();
    back.unmount();
    window.history.replaceState(null, '', '/dashboard');
    render(view(songs(1, 50), 200));
    expect(box()).toHaveValue('');
    expect(height()).toBe('3000px');
  });
});
