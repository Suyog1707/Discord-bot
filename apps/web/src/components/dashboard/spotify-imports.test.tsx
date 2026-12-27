import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type * as Navigation from 'next/navigation';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SpotifyImports } from './spotify-imports';

import { Toaster, toast } from '@/components/ui/toast';
import type { ActionResult } from '@/lib/action-result';
import type { PlaylistsPage } from '@/lib/services/playlist-pages';

const refresh = vi.fn();
vi.mock('next/navigation', async (original) => ({
  ...(await original<typeof Navigation>()),
  useRouter: () => ({ refresh }),
}));

const item = (name: string, importedPlaylistId: string | null = null, blocked = false) => ({
  spotifyId: `s-${name}`,
  name,
  trackCount: 3,
  owner: 'Sam',
  importedPlaylistId,
  importBlocked: blocked,
});

const action = vi.fn<(id: string) => Promise<ActionResult>>();
const fetchMock = vi.fn<() => Promise<Response>>();
const json = (body: unknown) => ({ json: () => Promise.resolve(body) }) as Response;

function setup(imports: PlaylistsPage['spotify']['imports'], linked = true) {
  render(
    <>
      <SpotifyImports spotify={{ linked, displayName: 'Sam', imports }} action={action} />
      <Toaster />
    </>,
  );
}

const button = (name: string) => screen.getByRole('button', { name: `Import ${name}` });

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock);
  action.mockReset().mockResolvedValue({ status: 'success', message: 'Imported.' });
  fetchMock.mockReset();
  refresh.mockReset();
});
afterEach(() => {
  act(() => {
    toast.dismiss();
  });
  vi.unstubAllGlobals();
});

describe('importing from Spotify', () => {
  it('points to Settings when Spotify is not linked', () => {
    setup(null, false);
    expect(screen.getByRole('link', { name: 'connect Spotify in Settings' })).toHaveAttribute(
      'href',
      '/dashboard/settings',
    );
  });

  it('lists only new items, blocks with a reason, and shows the rest on demand', () => {
    setup({
      status: 'ready',
      items: [
        item('Done', 'p1'),
        item('Locked', null, true),
        ...Array.from({ length: 13 }, (_, index) => item(`List ${String(index)}`)),
      ],
    });
    expect(screen.queryByText('Done')).not.toBeInTheDocument();
    expect(button('Locked')).toBeDisabled();
    expect(button('Locked')).toHaveAccessibleDescription(
      'Spotify only allows importing playlists you own or collaborate on.',
    );
    expect(screen.getAllByRole('listitem').length).toBe(12);
    fireEvent.click(screen.getByRole('button', { name: 'Show all 14' }));
    expect(screen.getAllByRole('listitem').length).toBe(14);
    expect(button('List 11')).toHaveFocus();
  });

  it('asks Spotify itself when slow, and drops a row once imported', async () => {
    fetchMock.mockResolvedValue(
      json({ success: true, data: [item('Done', 'p1'), item('Fresh'), item('Other')] }),
    );
    setup({ status: 'slow' });
    expect(screen.getByText('Loading your Spotify playlists…')).toBeInTheDocument();
    await screen.findByText('Fresh');
    expect(screen.queryByText('Done')).not.toBeInTheDocument();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fireEvent.click(button('Fresh'));
    await waitFor(() => {
      expect(screen.queryByText('Fresh')).not.toBeInTheDocument();
    });
    expect(action).toHaveBeenCalledWith('s-Fresh');
    expect(button('Other')).toBeInTheDocument();
  });

  it('can try a failed browser request again', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('offline'));
    fetchMock.mockResolvedValue(json({ success: true, data: [] }));
    setup({ status: 'slow' });
    fireEvent.click(await screen.findByRole('button', { name: 'Try again' }));
    await screen.findByText('All your Spotify playlists are already imported.');
  });

  it('shows a server failure and reloads on Try again', () => {
    setup({ status: 'failed', message: 'Spotify is not answering.' });
    expect(screen.getByText('Spotify is not answering.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refresh).toHaveBeenCalled();
  });
});
