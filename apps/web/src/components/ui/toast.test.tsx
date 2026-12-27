import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { toast, Toaster, useActionToast } from './toast';

import type { ActionResult } from '@/lib/action-result';

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => {
    toast.dismiss();
  });
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const list = () => screen.getByRole('list', { name: 'Notifications' });
const shown = () => within(list()).queryAllByRole('listitem');
const wait = (ms: number) => {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
};
const show = (fn: () => void) => {
  act(() => {
    fn();
  });
};

describe('Toaster', () => {
  it('announces success politely and errors assertively', () => {
    render(<Toaster />);
    show(() => {
      toast.success('Saved');
      toast.error('Could not save');
    });
    expect(screen.getByRole('status')).toHaveTextContent(/^Saved$/);
    expect(screen.getByRole('alert')).toHaveTextContent(/^Could not save$/);
  });

  it('keeps only the newest three', () => {
    render(<Toaster />);
    show(() => {
      for (const message of ['one', 'two', 'three', 'four']) toast(message);
    });
    expect(shown().map((item) => item.textContent)).toEqual(['two', 'three', 'four']);
  });

  it.each([
    ['plain', 5_000, () => toast('Plain')],
    ['action', 8_000, () => toast('Undo?', { action: { label: 'Undo', onClick: vi.fn() } })],
    ['error', 10_000, () => toast.error('Failed')],
  ])('closes a %s message after %i ms', (_, duration, make) => {
    render(<Toaster />);
    show(make);
    wait(duration - 1);
    expect(shown()).toHaveLength(1);
    wait(1);
    expect(shown()).toHaveLength(0);
  });

  it('keeps an endless message until it is dismissed', () => {
    render(<Toaster />);
    show(() => toast('Stays', { duration: Infinity }));
    wait(600_000);
    expect(shown()).toHaveLength(1);
  });

  it('marks its list so dialogs can ignore clicks on it', () => {
    render(<Toaster />);
    expect(list()).toHaveAttribute('data-toaster');
  });

  it('pauses on hover and resumes with the time that was left', () => {
    render(<Toaster />);
    show(() => toast('Saved'));
    wait(3_000);
    fireEvent.pointerEnter(list());
    wait(60_000);
    expect(shown()).toHaveLength(1);
    fireEvent.pointerLeave(list());
    wait(1_999);
    expect(shown()).toHaveLength(1);
    wait(1);
    expect(shown()).toHaveLength(0);
  });

  it('pauses while focus is inside and while the tab is hidden', () => {
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    render(<Toaster />);
    show(() => toast('Saved'));
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    act(() => {
      dismiss.focus();
    });
    wait(20_000);
    expect(shown()).toHaveLength(1);
    act(() => {
      dismiss.blur();
    });
    hidden.mockReturnValue(true);
    fireEvent(document, new Event('visibilitychange'));
    wait(20_000);
    expect(shown()).toHaveLength(1);
    hidden.mockReturnValue(false);
    fireEvent(document, new Event('visibilitychange'));
    wait(5_000);
    expect(shown()).toHaveLength(0);
  });

  it('does not stay paused after the focused message is dismissed', () => {
    render(<Toaster />);
    show(() => toast('First'));
    const dismiss = screen.getByRole('button', { name: 'Dismiss' });
    act(() => {
      dismiss.focus();
    });
    fireEvent.click(dismiss);
    expect(shown()).toHaveLength(0);
    show(() => toast('Second'));
    wait(5_000);
    expect(shown()).toHaveLength(0);
  });

  it('gives a message hidden behind a newer one its full time once shown', () => {
    render(<Toaster />);
    show(() => toast('Hidden'));
    const card = shown()[0]!;
    card.style.display = 'none';
    // Shorter than its time on screen, which must not count either.
    wait(4_500);
    expect(list()).toContainElement(card);
    card.style.display = '';
    wait(4_700);
    expect(shown()).toHaveLength(1);
    wait(600);
    expect(shown()).toHaveLength(0);
  });

  it('runs the action, then closes', () => {
    const onClick = vi.fn();
    render(<Toaster />);
    show(() => toast('Removed', { action: { label: 'Undo', onClick } }));
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(onClick).toHaveBeenCalledOnce();
    expect(shown()).toHaveLength(0);
  });

  it('dismisses one message by id', () => {
    render(<Toaster />);
    let id = '';
    show(() => {
      id = toast('one');
      toast('two');
    });
    show(() => {
      toast.dismiss(id);
    });
    expect(shown().map((item) => item.textContent)).toEqual(['two']);
  });
});

describe('useActionToast', () => {
  function Probe({ result }: { result: ActionResult }) {
    useActionToast(result);
    return <Toaster />;
  }

  it('toasts each result once, also in StrictMode', () => {
    const first: ActionResult = { status: 'success', message: 'Imported 2 tracks' };
    const view = (result: ActionResult) => (
      <StrictMode>
        <Probe result={result} />
      </StrictMode>
    );
    const { rerender } = render(view({ status: 'idle' }));
    expect(shown()).toHaveLength(0);
    rerender(view(first));
    rerender(view(first));
    expect(shown()).toHaveLength(1);
    rerender(view({ status: 'error', message: 'Spotify denied access' }));
    expect(shown()).toHaveLength(2);
    expect(screen.getByRole('alert')).toHaveTextContent('Spotify denied access');
  });
});
