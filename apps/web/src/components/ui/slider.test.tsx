import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

import { Slider } from './slider';

const range = () => screen.getByRole('slider', { name: 'Volume' });
const move = (value: number) => fireEvent.change(range(), { target: { value: String(value) } });

describe('Slider', () => {
  it('commits once when a drag or key press ends, only for a new value', () => {
    const change = vi.fn();
    const commit = vi.fn();
    render(
      <Slider
        aria-label="Volume"
        defaultValue={50}
        suffix="%"
        onValueChange={change}
        onValueCommit={commit}
      />,
    );
    move(60);
    move(70);
    expect(commit).not.toHaveBeenCalled();
    expect(range()).toHaveAttribute('aria-valuetext', '70%');
    fireEvent.pointerUp(range());
    fireEvent.blur(range());
    expect(commit.mock.calls).toEqual([[70]]);
    move(80);
    move(70);
    fireEvent.keyUp(range());
    expect(commit).toHaveBeenCalledTimes(1);
    expect(change).toHaveBeenCalledTimes(4);
  });

  it('commits when the browser cancels the pointer', () => {
    const commit = vi.fn();
    render(<Slider aria-label="Volume" defaultValue={5} onValueCommit={commit} />);
    move(9);
    fireEvent.pointerCancel(range());
    expect(commit.mock.calls).toEqual([[9]]);
  });

  it('compares with the latest value given from outside', () => {
    const commit = vi.fn();
    const { rerender } = render(<Slider aria-label="Volume" value={50} onValueCommit={commit} />);
    rerender(<Slider aria-label="Volume" value={20} onValueCommit={commit} />);
    rerender(<Slider aria-label="Volume" value={20} onValueCommit={commit} />);
    expect(range()).toHaveValue('20');
    fireEvent.blur(range());
    expect(commit).not.toHaveBeenCalled();
  });
});
