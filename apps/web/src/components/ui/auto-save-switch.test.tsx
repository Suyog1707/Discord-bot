import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AutoSaveSwitch } from './auto-save-switch';
import { toast, Toaster } from './toast';

import type { ActionResult } from '@/lib/action-result';

afterEach(() => {
  act(() => {
    toast.dismiss();
  });
});

function setup(defaultChecked = false) {
  let resolve: (result: ActionResult) => void = () => undefined;
  let reject: (error: unknown) => void = () => undefined;
  const save = vi.fn(
    () =>
      new Promise<ActionResult>((done, fail) => {
        resolve = done;
        reject = fail;
      }),
  );
  const view = (checked: boolean) => (
    <>
      <AutoSaveSwitch label="Autoplay" defaultChecked={checked} save={save} />
      <Toaster />
    </>
  );
  const { rerender } = render(view(defaultChecked));
  const control = screen.getByRole('switch', { name: 'Autoplay' });
  return {
    save,
    control,
    settle: (result: ActionResult) =>
      act(async () => {
        resolve(result);
        await Promise.resolve();
      }),
    fail: (error: unknown) =>
      act(async () => {
        reject(error);
        await Promise.resolve();
      }),
    update: (checked: boolean) => {
      rerender(view(checked));
    },
  };
}

describe('AutoSaveSwitch', () => {
  it('flips at once, saves and toasts the result', async () => {
    const { save, control, settle } = setup();
    fireEvent.click(control);
    expect(control).toBeChecked();
    expect(save).toHaveBeenCalledExactlyOnceWith(true);
    await settle({ status: 'success', message: 'Autoplay on' });
    expect(control).toBeChecked();
    expect(screen.getByRole('status')).toHaveTextContent('Autoplay on');
  });

  it('ignores input while saving but keeps focus', async () => {
    const { save, control, settle } = setup();
    control.focus();
    fireEvent.click(control);
    fireEvent.click(control);
    expect(save).toHaveBeenCalledOnce();
    expect(control).toBeChecked();
    expect(control).toBeEnabled();
    expect(control).toHaveFocus();
    await settle({ status: 'idle' });
    fireEvent.click(control);
    expect(save).toHaveBeenLastCalledWith(false);
  });

  it('flips back and shows the message on an error result', async () => {
    const { control, settle } = setup(true);
    fireEvent.click(control);
    await settle({ status: 'error', message: 'Not your server' });
    expect(control).toBeChecked();
    expect(screen.getByRole('alert')).toHaveTextContent('Not your server');
  });

  it('flips back when the save throws', async () => {
    const { control, fail } = setup();
    fireEvent.click(control);
    await fail(new Error('database password'));
    expect(control).not.toBeChecked();
    const alert = screen.getByRole('alert');
    expect(alert).not.toBeEmptyDOMElement();
    expect(alert).not.toHaveTextContent('database password');
  });

  it('follows a new value from the server', () => {
    const { control, update } = setup();
    update(true);
    expect(control).toBeChecked();
    update(false);
    expect(control).not.toBeChecked();
  });
});
