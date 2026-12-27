import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

import { Dialog, DialogContent } from './dialog';
import { SearchInput } from './search-input';

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const type = (value: string) =>
  fireEvent.change(screen.getByRole('searchbox', { name: 'Search' }), { target: { value } });
const wait = (ms: number) => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};

function setup(value = '') {
  const onSearch = vi.fn();
  const view = render(<SearchInput label="Search" value={value} onSearch={onSearch} />);
  const update = (next: string) => {
    view.rerender(<SearchInput label="Search" value={next} onSearch={onSearch} />);
  };
  return { onSearch, update, box: screen.getByRole('searchbox'), view };
}

describe('SearchInput', () => {
  it('searches once after a quiet spell', () => {
    const { onSearch, box } = setup();
    type('a');
    wait(200);
    type('ab');
    expect(box).toHaveValue('ab');
    wait(249);
    expect(onSearch).not.toHaveBeenCalled();
    wait(1);
    expect(onSearch.mock.calls).toEqual([['ab']]);
  });

  it('searches on Enter without submitting the form', () => {
    const onSearch = vi.fn();
    const submit = vi.fn();
    render(
      <form onSubmit={submit}>
        <SearchInput label="Search" value="" onSearch={onSearch} />
      </form>,
    );
    type('abc');
    const allowed = fireEvent.keyDown(screen.getByRole('searchbox'), { key: 'Enter' });
    wait(1000);
    expect(allowed).toBe(false);
    expect(onSearch.mock.calls).toEqual([['abc']]);
  });

  it('clears at once from the button or Escape and keeps focus', () => {
    const { onSearch, box } = setup('old');
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    expect(box).toHaveValue('');
    expect(box).toHaveFocus();
    expect(onSearch).toHaveBeenLastCalledWith('');
    type('new');
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(box).toHaveValue('');
    wait(1000);
    expect(onSearch.mock.calls).toEqual([[''], ['']]);
  });

  it('keeps newer typing when its own search echoes back', () => {
    const { update, box } = setup();
    type('ab');
    wait(250);
    type('abc');
    update('ab');
    expect(box).toHaveValue('abc');
  });

  it('follows a change from outside and drops the pending search', () => {
    const { onSearch, update, box } = setup('one');
    type('typing');
    update('two');
    expect(box).toHaveValue('two');
    wait(1000);
    expect(onSearch).not.toHaveBeenCalled();
  });

  it('keeps newer typing when the echo comes back trimmed', () => {
    const { update, box } = setup();
    type('hello ');
    wait(250);
    type('hello w');
    update('hello');
    expect(box).toHaveValue('hello w');
  });

  it('keeps newer typing when only the spacing of the query changed', () => {
    const { update, box } = setup('hello');
    type('hello ');
    wait(250);
    type('hello w');
    update('hello ');
    expect(box).toHaveValue('hello w');
  });

  it.each([[['']], [['x', 'hello']]])(
    'follows outside changes %j after a query the parent trimmed away',
    (changes) => {
      const { update, box } = setup('hello');
      type('hello ');
      wait(250);
      for (const next of changes) {
        update(next);
        expect(box).toHaveValue(next);
      }
    },
  );

  it('records a query sent after an echo arrived while it was waiting', () => {
    const { update, box } = setup();
    type('a');
    wait(250);
    type('');
    update('a');
    wait(250);
    type('b');
    update('');
    expect(box).toHaveValue('b');
  });

  it('loses nothing when a slow parent returns each query as sent', () => {
    const { update, box } = setup();
    for (const query of ['hello', 'hello ']) {
      type(query);
      wait(250);
    }
    type('hello w');
    for (const echo of ['hello', 'hello ']) {
      update(echo);
      expect(box).toHaveValue('hello w');
    }
  });

  it('stays empty while a slow parent catches up', () => {
    const { onSearch, update, box } = setup();
    for (const query of ['a ', 'a', 'a b', '']) {
      type(query);
      wait(250);
    }
    expect(onSearch).toHaveBeenLastCalledWith('');
    for (const echo of ['a ', 'a', 'a b', '']) {
      update(echo);
      expect(box).toHaveValue('');
    }
  });

  it('forgets superseded queries, so a later outside clear is followed', () => {
    const { update, box } = setup();
    for (const query of ['ab', '', 'ab']) {
      type(query);
      wait(250);
    }
    update('ab');
    update('');
    expect(box).toHaveValue('');
  });

  it('keeps a surrounding dialog open when Escape only clears the text', () => {
    const close = vi.fn();
    render(
      <Dialog open onOpenChange={close}>
        <DialogContent title="Find">
          <SearchInput label="Search" value="abc" onSearch={vi.fn()} />
        </DialogContent>
      </Dialog>,
    );
    const box = screen.getByRole('searchbox');
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(box).toHaveValue('');
    expect(close).not.toHaveBeenCalled();
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(close).toHaveBeenCalledWith(false);
  });

  it('cancels the pending search on unmount', () => {
    const { onSearch, view } = setup();
    type('a');
    view.unmount();
    wait(1000);
    expect(onSearch).not.toHaveBeenCalled();
  });
});
