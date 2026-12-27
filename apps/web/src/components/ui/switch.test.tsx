import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

import { Switch, SwitchField } from './switch';

describe('Switch', () => {
  it('submits as a checkbox', () => {
    const change = vi.fn();
    render(
      <form aria-label="f">
        <Switch name="on" aria-label="Repeat" onCheckedChange={change} />
      </form>,
    );
    fireEvent.click(screen.getByRole('switch', { name: 'Repeat' }));
    expect(change).toHaveBeenCalledWith(true);
    expect(new FormData(screen.getByRole<HTMLFormElement>('form')).get('on')).toBe('on');
  });

  it('keeps a controlled state after its form resets', () => {
    const { rerender } = render(
      <form aria-label="f">
        <Switch aria-label="Repeat" checked={false} />
      </form>,
    );
    rerender(
      <form aria-label="f">
        <Switch aria-label="Repeat" checked />
      </form>,
    );
    act(() => {
      screen.getByRole<HTMLFormElement>('form').reset();
    });
    expect(screen.getByRole('switch')).toBeChecked();
  });

  it('names the field by its label and describes it by the help', () => {
    render(<SwitchField label="Autoplay" help="Keeps the music going" />);
    const control = screen.getByRole('switch', { name: 'Autoplay' });
    expect(control).toHaveAccessibleDescription('Keeps the music going');
    fireEvent.click(screen.getByText('Autoplay'));
    expect(control).toBeChecked();
  });
});
