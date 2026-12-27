import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PlaylistTitle } from './playlist-title';

import { toast, Toaster } from '@/components/ui/toast';
import type { ActionResult } from '@/lib/action-result';

const rename = vi.fn<(name: string) => Promise<ActionResult>>();

function setup() {
  render(
    <>
      <PlaylistTitle name="Road trip" rename={rename} />
      <Toaster />
    </>,
  );
}

const edit = () => {
  fireEvent.click(screen.getByRole('button', { name: 'Edit name' }));
};
const box = () => screen.getByRole('textbox', { name: 'Playlist name' });
const type = (value: string) => {
  fireEvent.change(box(), { target: { value } });
};
const press = (name: string) => {
  fireEvent.click(screen.getByRole('button', { name }));
};
const heading = () => screen.getByRole('heading', { level: 1 });

beforeEach(() => {
  rename.mockReset().mockResolvedValue({ status: 'success', message: 'Playlist renamed.' });
});
afterEach(() => {
  act(() => {
    toast.dismiss();
  });
});

describe('PlaylistTitle', () => {
  it('saves a new name, shows it at once and returns to the edit button', async () => {
    setup();
    edit();
    const input = box() as HTMLInputElement;
    expect(input).toHaveFocus();
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe('Road trip'.length);
    expect(input).toBeRequired();
    expect(input).toHaveAttribute('maxlength', '100');
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);

    type('  Night drive ');
    press('Save');
    await waitFor(() => {
      expect(screen.queryByRole('textbox')).toBeNull();
    });
    expect(rename).toHaveBeenCalledWith('Night drive');
    expect(heading()).toHaveTextContent('Night drive');
    expect(screen.getByRole('button', { name: 'Edit name' })).toHaveFocus();
    expect(screen.getAllByText('Playlist renamed.')).not.toHaveLength(0);
  });

  it.each(['Cancel', 'Escape'])('%s leaves the name as it was', (how) => {
    setup();
    edit();
    type('Other');
    if (how === 'Cancel') press('Cancel');
    else fireEvent.keyDown(box(), { key: 'Escape' });
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(heading()).toHaveTextContent('Road trip');
    expect(screen.getByRole('button', { name: 'Edit name' })).toHaveFocus();
    expect(rename).not.toHaveBeenCalled();
  });

  it('keeps the typed name and shows why it was refused', async () => {
    rename.mockResolvedValue({ status: 'error', message: 'That name is already used.' });
    setup();
    edit();
    type('Taken');
    press('Save');
    expect(await screen.findByRole('textbox')).toHaveAccessibleDescription(
      'That name is already used.',
    );
    expect(box()).toHaveValue('Taken');
    expect(heading()).toHaveTextContent('Road trip');
  });

  it('does not call the server for an unchanged or blank name', () => {
    setup();
    edit();
    type('   ');
    press('Save');
    expect(screen.getByText('Enter a name for the playlist.')).toBeInTheDocument();
    type('Road trip ');
    press('Save');
    expect(screen.queryByRole('textbox')).toBeNull();
    expect(rename).not.toHaveBeenCalled();
  });
});
