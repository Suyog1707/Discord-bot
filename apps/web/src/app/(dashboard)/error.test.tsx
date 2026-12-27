import { fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import DashboardError from './error';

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

it('leaves the reference out without a digest', () => {
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
  render(<DashboardError error={new Error('boom')} reset={vi.fn()} />);
  expect(screen.queryByText(/Reference/)).toBeNull();
});
