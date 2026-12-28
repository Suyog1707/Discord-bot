import { act, createEvent, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { Dialog, DialogContent, DialogTrigger } from './dialog';
import { toast, Toaster } from './toast';

describe('Dialog', () => {
  it('is named by its title and closes with the X, without Radix warnings', () => {
    const warn = vi.spyOn(console, 'warn');
    render(
      <Dialog>
        <DialogTrigger>Edit</DialogTrigger>
        <DialogContent title="Edit playlist">Body</DialogContent>
      </Dialog>,
    );
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByRole('dialog', { name: 'Edit playlist' })).toBeVisible();

    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('is described by its description', () => {
    render(
      <Dialog open>
        <DialogContent title="Rename" description="Only you see this name." />
      </Dialog>,
    );
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription('Only you see this name.');
  });

  it('stays open when a toast is pressed, and closes for other outside presses', async () => {
    const onOpenChange = vi.fn();
    const onInteractOutside = vi.fn();
    render(
      <>
        <ol data-toaster="">
          <li>
            <button type="button">Undo</button>
          </li>
        </ol>
        <p>Elsewhere</p>
        <Dialog open onOpenChange={onOpenChange}>
          <DialogContent title="Rename" onInteractOutside={onInteractOutside} />
        </Dialog>
      </>,
    );
    // Radix starts listening for outside presses a tick after opening.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    fireEvent.pointerDown(screen.getByText('Undo'), { button: 0, pointerType: 'mouse' });
    expect(onInteractOutside).toHaveBeenCalledOnce();
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.pointerDown(screen.getByText('Elsewhere'), { button: 0, pointerType: 'mouse' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('leaves a message and its Undo in reach of screen readers', () => {
    render(
      <>
        <p>Behind</p>
        <Toaster />
        <Dialog>
          <DialogTrigger>Edit</DialogTrigger>
          <DialogContent title="Rename" />
        </Dialog>
      </>,
    );
    act(() => {
      toast('Removed', { action: { label: 'Undo', onClick: vi.fn() } });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    // By role leaves out what is hidden from screen readers.
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Undo' })).toBeVisible();
    act(() => {
      toast('Later', { action: { label: 'Undo later', onClick: vi.fn() } });
    });
    expect(screen.getByRole('button', { name: 'Undo later' })).toBeVisible();
    act(() => {
      toast.dismiss();
    });
  });

  it('stays open when the pressed toast is gone before Radix looks at the press', async () => {
    const onOpenChange = vi.fn();
    render(
      <>
        <ol data-toaster="">
          <li>
            <button
              type="button"
              onClick={(event) => {
                event.currentTarget.closest('ol')?.replaceChildren();
              }}
            >
              Undo
            </button>
          </li>
        </ol>
        <Dialog open onOpenChange={onOpenChange}>
          <DialogContent title="Rename" />
        </Dialog>
      </>,
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));

    const undo = screen.getByText('Undo');
    // jsdom drops these two, and Radix only waits for the click when it sees them.
    const press = createEvent.pointerDown(undo);
    Object.defineProperties(press, { button: { value: 0 }, pointerType: { value: 'touch' } });
    fireEvent(undo, press);
    fireEvent.click(undo);
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));

    expect(undo).not.toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
