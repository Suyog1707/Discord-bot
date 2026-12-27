import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { ConfirmDialog } from './confirm-dialog';
import { DropdownMenuItem, MoreMenu } from './dropdown-menu';

beforeAll(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    },
  );
});

const openMenu = () => {
  const button = screen.getByRole('button', { name: 'Song options' });
  button.focus();
  fireEvent.keyDown(button, { key: 'Enter' });
  return button;
};

function RemoveFromMenu() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <MoreMenu label="Song options">
        <DropdownMenuItem
          variant="destructive"
          onSelect={() => {
            setOpen(true);
          }}
        >
          Remove
        </DropdownMenuItem>
      </MoreMenu>
      <ConfirmDialog
        title="Remove this song?"
        confirmLabel="Remove song"
        open={open}
        onOpenChange={setOpen}
        onConfirm={() => undefined}
      />
    </>
  );
}

describe('MoreMenu', () => {
  it('runs the chosen item', () => {
    const onSelect = vi.fn();
    render(
      <MoreMenu label="Song options">
        <DropdownMenuItem onSelect={onSelect}>Play next</DropdownMenuItem>
      </MoreMenu>,
    );
    openMenu();
    fireEvent.click(screen.getByRole('menuitem', { name: 'Play next' }));
    expect(onSelect).toHaveBeenCalledOnce();
    expect(screen.queryByRole('menu')).toBeNull();
  });

  it('keeps neighbouring text pieces in one box, apart from icons', () => {
    const name = 'Road trip';
    render(
      <MoreMenu label="Song options">
        <DropdownMenuItem>
          <svg data-testid="icon" />
          Remove from {name} ({3})
        </DropdownMenuItem>
      </MoreMenu>,
    );
    openMenu();
    const item = screen.getByRole('menuitem');
    expect(item.children).toHaveLength(2);
    expect(item.children[1]).toHaveTextContent('Remove from Road trip (3)');
  });

  it('returns focus to its button after a dialog opened from an item closes', async () => {
    render(<RemoveFromMenu />);
    const button = openMenu();
    const item = screen.getByRole('menuitem', { name: 'Remove' });
    item.focus();
    fireEvent.keyDown(item, { key: 'Enter' });

    const cancel = await screen.findByRole('button', { name: 'Cancel' });
    await waitFor(() => {
      expect(cancel).toHaveFocus();
    });
    fireEvent.click(cancel);
    await waitFor(() => {
      expect(button).toHaveFocus();
    });
  });
});
