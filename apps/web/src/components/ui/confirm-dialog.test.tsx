import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { redirect } from 'next/navigation';
import { Component, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { ConfirmDialog, type ConfirmDialogProps } from './confirm-dialog';

function renderDialog(onConfirm: ConfirmDialogProps['onConfirm']) {
  render(
    <ConfirmDialog
      title="Clear history?"
      confirmLabel="Clear"
      trigger={<button type="button">Clear history</button>}
      onConfirm={onConfirm}
    />,
  );
  fireEvent.click(screen.getByRole('button', { name: 'Clear history' }));
}

const confirm = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
};

describe('ConfirmDialog', () => {
  it('starts on Cancel and gives focus back to the trigger', async () => {
    renderDialog(() => Promise.resolve());
    expect(screen.getByRole('alertdialog', { name: 'Clear history?' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Cancel' })).toHaveFocus();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Clear history' })).toHaveFocus();
    });
  });

  it('runs once, cannot be closed while running, then closes', async () => {
    let finish: () => void = () => undefined;
    const onConfirm = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    renderDialog(onConfirm);
    confirm();
    const button = screen.getByRole('button', { name: 'Clear' });
    fireEvent.click(button);

    expect(onConfirm).toHaveBeenCalledOnce();
    expect(button).toHaveAttribute('aria-busy', 'true');
    const cancel = screen.getByRole('button', { name: 'Cancel' });
    expect(cancel).toHaveAttribute('aria-disabled', 'true');
    // Both stay focusable, so focus cannot fall behind the dialog.
    expect(cancel).toBeEnabled();
    expect(button).toBeEnabled();
    fireEvent.click(cancel);
    expect(screen.getByRole('alertdialog')).toBeVisible();
    fireEvent.keyDown(screen.getByRole('alertdialog'), { key: 'Escape' });
    expect(screen.getByRole('alertdialog')).toBeVisible();

    await act(async () => {
      finish();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
  });

  it('does not run a synchronous action twice before the dialog has closed', async () => {
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        title="Clear?"
        confirmLabel="Clear"
        trigger={<button type="button">Clear history</button>}
        onConfirm={onConfirm}
      />,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Clear history' }));
    const button = screen.getByRole('button', { name: 'Clear' });

    // Inside one `act` nothing re-renders, as between two quick clicks.
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
      await new Promise((resolve) => setTimeout(resolve, 0));
      fireEvent.click(button);
    });
    expect(onConfirm).toHaveBeenCalledOnce();

    // Opening again allows it to run again.
    fireEvent.click(screen.getByRole('button', { name: 'Clear history' }));
    confirm();
    expect(onConfirm).toHaveBeenCalledTimes(2);
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).toBeNull();
    });
  });

  it('stays open with the message of an error result, ready to retry', async () => {
    renderDialog(() => Promise.resolve({ status: 'error', message: 'Not your playlist' }));
    confirm();
    expect(await screen.findByRole('alert')).toHaveTextContent('Not your playlist');
    expect(screen.getByRole('button', { name: 'Clear' })).toHaveFocus();
    expect(screen.getByRole('alertdialog')).toBeVisible();
  });

  it('stays open with a safe message when the action throws', async () => {
    renderDialog(() => Promise.reject(new Error('database password')));
    confirm();
    const alert = await screen.findByRole('alert');
    expect(alert).not.toHaveTextContent('database password');
    const button = screen.getByRole('button', { name: 'Clear' });
    await waitFor(() => {
      expect(button).not.toHaveAttribute('aria-busy');
    });
    expect(button).toHaveFocus();
  });

  it('lets a redirect thrown by the action reach the error boundary', async () => {
    const caught = vi.fn();
    class Boundary extends Component<{ children: ReactNode }, { failed: boolean }> {
      override state = { failed: false };
      static getDerivedStateFromError() {
        return { failed: true };
      }
      override componentDidCatch(error: unknown) {
        caught(error);
      }
      override render() {
        return this.state.failed ? null : this.props.children;
      }
    }
    const silence = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    render(
      <Boundary>
        <ConfirmDialog
          title="Delete?"
          confirmLabel="Delete"
          open
          onConfirm={() => Promise.resolve().then(() => redirect('/playlists'))}
        />
      </Boundary>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

    await waitFor(() => {
      expect(caught).toHaveBeenCalledOnce();
    });
    expect(String((caught.mock.calls[0]?.[0] as { digest?: string }).digest)).toContain(
      'NEXT_REDIRECT',
    );
    silence.mockRestore();
  });
});
