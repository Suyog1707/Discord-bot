import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PlaylistLibrary } from './playlist-library';

import { Toaster, toast } from '@/components/ui/toast';
import type { ActionResult } from '@/lib/action-result';
import type { PlaylistCard } from '@/lib/services/playlists';

const playlist = (name: string, patch: Partial<PlaylistCard> = {}): PlaylistCard => ({
  id: `id-${name}`,
  name,
  description: null,
  visibility: 'PRIVATE',
  folder: null,
  spotifyId: null,
  syncedAt: null,
  trackCount: 2,
  playCount: 0,
  updatedAt: new Date('2026-01-01T00:00:00Z'),
  tracks: [],
  sync: null,
  ...patch,
});

const action = () => vi.fn<(id: string) => Promise<ActionResult>>();
const duplicate = action();
const remove = action();
const resync = action();

function setup(playlists: PlaylistCard[], q = '') {
  render(
    <>
      <PlaylistLibrary
        playlists={playlists}
        initialQuery={{ q, sort: 'name' }}
        duplicate={duplicate}
        remove={remove}
        resync={resync}
      />
      <Toaster />
    </>,
  );
}

const names = () =>
  screen.queryAllByRole('heading', { level: 3 }).map((heading) => heading.textContent);
const box = () => screen.getByRole('searchbox', { name: 'Search playlists' });
const openDelete = async (name: string) => {
  fireEvent.keyDown(screen.getByRole('button', { name: `More actions for ${name}` }), {
    key: 'Enter',
  });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Delete' }));
  return screen.findByRole('alertdialog');
};

beforeEach(() => {
  window.history.replaceState(null, '', '/dashboard/playlists?sort=name');
  duplicate.mockReset();
  remove.mockReset().mockResolvedValue({ status: 'success', message: 'Playlist deleted.' });
});
afterEach(() => {
  act(() => {
    toast.dismiss();
  });
});

describe('the playlist library', () => {
  it('searches as typed, says when nothing matches, and clears', () => {
    setup([playlist('Alpha'), playlist('Beta', { folder: 'Chill' })]);
    expect(names()).toEqual(['Alpha', 'Beta']);

    fireEvent.change(box(), { target: { value: 'zzz' } });
    fireEvent.keyDown(box(), { key: 'Enter' });
    expect(screen.getByText('No playlists match')).toBeInTheDocument();
    expect(screen.getByText('0 playlists match')).toHaveAttribute('role', 'status');
    expect(window.location.search).toBe('?q=zzz&sort=name');

    fireEvent.click(screen.getByRole('button', { name: 'Clear' }));
    expect(box()).toHaveFocus();
    expect(names()).toEqual(['Alpha', 'Beta']);
    expect(window.location.search).toBe('?sort=name');
  });

  it('gives playlists without a folder a heading of their own', () => {
    setup([playlist('Alpha'), playlist('Beta', { folder: 'Chill' })]);
    expect(
      screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent),
    ).toEqual(['Your playlists', 'Chill']);
  });

  it('follows Back to another query', () => {
    setup([playlist('Alpha'), playlist('Beta')]);
    act(() => {
      window.history.replaceState(null, '', '/dashboard/playlists?q=bet');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(names()).toEqual(['Beta']);
  });

  it('keeps the cover link out of the keyboard and reader path', () => {
    setup([playlist('Alpha', { trackCount: 1 })]);
    expect(screen.getAllByRole('link', { name: 'Alpha' })).toHaveLength(1);
    expect(screen.getByText('1 song, private')).toBeInTheDocument();
  });

  it('asks before deleting, then moves focus to the next card', async () => {
    setup([playlist('Alpha'), playlist('Beta')]);
    const dialog = await openDelete('Alpha');
    expect(remove).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    await waitFor(() => {
      expect(screen.getByRole('link', { name: 'Beta' })).toHaveFocus();
    });
    expect(remove).toHaveBeenCalledWith('id-Alpha');
    expect(names()).toEqual(['Beta']);
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(screen.getAllByText('Playlist deleted.').length).toBeGreaterThan(0);
  });

  it('keeps the dialog open with the reason when deleting fails', async () => {
    remove.mockRejectedValue(new TypeError('Failed to fetch'));
    setup([playlist('Alpha')]);
    const dialog = await openDelete('Alpha');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }));
    expect(await within(dialog).findByRole('alert')).toBeInTheDocument();
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();
  });
});
