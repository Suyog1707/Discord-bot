import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { ResyncButton } from './resync-button';

import { Toaster, toast } from '@/components/ui/toast';
import type { ActionResult } from '@/lib/action-result';
import type { PlaylistSyncInfo } from '@/lib/services/playlists';

const action = vi.fn<(id: string) => Promise<ActionResult>>();

function setup(sync: Partial<PlaylistSyncInfo> = {}) {
  render(
    <>
      <ResyncButton
        playlistId="p1"
        name="Mix"
        sync={{ lastSyncedAt: null, allowed: true, reason: null, ...sync }}
        action={action}
      />
      <Toaster />
    </>,
  );
}

const button = () => screen.getByRole('button', { name: /Mix$/ });

afterEach(() => {
  act(() => {
    toast.dismiss();
  });
  action.mockReset();
});

describe('the Re-sync button', () => {
  it('shows progress, ignores a second click and toasts the result', async () => {
    let finish: (result: ActionResult) => void = () => undefined;
    action.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    setup();
    expect(screen.getByText('Not synced yet')).toBeInTheDocument();

    fireEvent.click(button());
    await waitFor(() => {
      expect(button()).toHaveAttribute('aria-busy', 'true');
    });
    expect(button()).toHaveTextContent('Syncing…');
    fireEvent.click(button());
    expect(action).toHaveBeenCalledTimes(1);

    await act(async () => {
      finish({ status: 'success', message: 'Already up to date.' });
      await Promise.resolve();
    });
    expect((await screen.findAllByText('Already up to date.')).length).toBeGreaterThan(0);
    expect(button()).toHaveTextContent('Re-sync');
    expect(button()).not.toHaveAttribute('aria-busy');
  });

  it('turns a lost connection into an error that can be tried again', async () => {
    action.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    action.mockResolvedValue({ status: 'success', message: '1 song added.' });
    setup({ lastSyncedAt: new Date('2026-12-23T12:00:00Z') });
    expect(screen.getByText(/Synced/)).toHaveTextContent('Synced 23 Dec 2026');

    fireEvent.click(button());
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    expect((await screen.findAllByText('1 song added.')).length).toBeGreaterThan(0);
    expect(action).toHaveBeenCalledTimes(2);
  });

  it('is disabled with the reason as its description', () => {
    setup({ allowed: false, reason: 'Connect Spotify again.' });
    expect(button()).toBeDisabled();
    expect(button()).toHaveAccessibleDescription('Connect Spotify again.');
    expect(screen.getByText('Connect Spotify again.')).toBeVisible();
  });
});
