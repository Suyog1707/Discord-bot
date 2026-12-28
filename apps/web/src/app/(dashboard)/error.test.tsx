import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import DashboardError from './error';

const reload = vi.hoisted(() => ({
  shouldReload: vi.fn((error: { digest?: string }) => error.digest === undefined),
  reloadPage: vi.fn(() => true),
}));
vi.mock('@/lib/reload-once', () => reload);

afterEach(() => {
  vi.restoreAllMocks();
});

it('shows the reference, not the message, and retries', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const reset = vi.fn();
  render(
    <DashboardError
      error={Object.assign(new Error('private detail'), { digest: 'abc123' })}
      reset={reset}
    />,
  );
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Something went wrong');
  expect(screen.getByText('Reference: abc123')).toBeInTheDocument();
  expect(document.body.textContent).not.toContain('private detail');
  // The layout already provides <main>.
  expect(screen.queryByRole('main')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(reset).toHaveBeenCalledOnce();
});

it('reloads once for a browser error, then shows it without a reference', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  const { unmount } = render(<DashboardError error={new Error('boom')} reset={vi.fn()} />);
  expect(reload.reloadPage).toHaveBeenCalledOnce();
  expect(screen.queryByRole('heading')).toBeNull();
  unmount();

  reload.shouldReload.mockReturnValue(false);
  render(<DashboardError error={new Error('boom')} reset={vi.fn()} />);
  expect(reload.reloadPage).toHaveBeenCalledOnce();
  expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Something went wrong');
  expect(screen.queryByText(/Reference/)).toBeNull();
});

it('shows the error when the page cannot reload', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  reload.shouldReload.mockReturnValue(true);
  reload.reloadPage.mockReturnValue(false);
  render(<DashboardError error={new Error('boom')} reset={vi.fn()} />);
  expect(screen.getByRole('heading', { level: 1 })).toBeInTheDocument();
});
