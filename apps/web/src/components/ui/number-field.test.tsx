import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { useActionState, useState } from 'react';

import { NumberField } from './number-field';

const box = () => screen.getByRole('spinbutton', { name: 'Minutes' });
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

function Form({ controlled }: { controlled: boolean }) {
  const [typed, setTyped] = useState(20);
  const [saved, save] = useActionState((_: number, data: FormData) => Number(data.get('m')), 20);
  return (
    <form action={save}>
      <NumberField
        aria-label="Minutes"
        name="m"
        {...(controlled ? { value: typed, onValueChange: setTyped } : { defaultValue: saved })}
      />
      <button>Save</button>
    </form>
  );
}

describe('NumberField', () => {
  it.each([true, false])(
    'keeps the saved number after a form action while focused (controlled: %s)',
    async (controlled) => {
      render(<Form controlled={controlled} />);
      box().focus();
      fireEvent.change(box(), { target: { value: '30' } });
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Save' }));
        await new Promise((done) => setTimeout(done, 10));
      });
      expect(box()).toHaveValue(30);
    },
  );

  it('steps within the limits', () => {
    const change = vi.fn();
    render(<NumberField aria-label="Minutes" defaultValue={9} max={10} onValueChange={change} />);
    press('Increase');
    press('Increase');
    expect(box()).toHaveValue(10);
    press('Decrease');
    expect(change.mock.calls).toEqual([[10], [10], [9]]);
  });

  it.each([
    { from: 1.5, step: 1, min: 1, up: 2, down: 1 },
    { from: 2, step: 1, min: 1, up: 3, down: 1 },
    { from: 1.2, step: 1, min: undefined, up: 2, down: 1 },
    { from: 0.3, step: 0.1, min: 0, up: 0.4, down: 0.2 },
    { from: 7, step: 5, min: 0, up: 10, down: 5 },
    { from: 0.5, step: 1, min: 0.5, up: 1.5, down: 0.5 },
    { from: -1.5, step: 1, min: undefined, up: -1, down: -2 },
  ])('goes from $from to the next step of $step', ({ from, step, min, up, down }) => {
    const field = (key: string) => (
      <NumberField key={key} aria-label="Minutes" defaultValue={from} step={step} min={min} />
    );
    const { rerender } = render(field('up'));
    press('Increase');
    expect(box()).toHaveValue(up);
    rerender(field('down'));
    press('Decrease');
    expect(box()).toHaveValue(down);
  });

  it('gives the input the full 44px inside the border', () => {
    render(<NumberField aria-label="Minutes" />);
    expect(box()).toHaveClass('h-11', '-my-px');
  });

  it('clamps on blur, not while typing', () => {
    const change = vi.fn();
    render(<NumberField aria-label="Minutes" min={10} max={60} onValueChange={change} />);
    fireEvent.change(box(), { target: { value: '1' } });
    expect(box()).toHaveValue(1);
    expect(change).not.toHaveBeenCalled();
    fireEvent.blur(box());
    expect(box()).toHaveValue(10);
    expect(change.mock.calls).toEqual([[10]]);
    fireEvent.change(box(), { target: { value: '' } });
    fireEvent.blur(box());
    expect(change).toHaveBeenCalledTimes(1);
  });

  it('follows a controlled value', () => {
    const { rerender } = render(
      <form aria-label="f">
        <NumberField aria-label="Minutes" name="m" value={5} />
      </form>,
    );
    rerender(
      <form aria-label="f">
        <NumberField aria-label="Minutes" name="m" value={8} />
      </form>,
    );
    expect(box()).toHaveValue(8);
  });
});
