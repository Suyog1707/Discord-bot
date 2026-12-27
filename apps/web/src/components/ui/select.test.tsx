import { fireEvent, render, screen } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { Select } from './select';

beforeAll(() => {
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.scrollIntoView = () => undefined;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    },
  );
});

const options = [
  { value: '', label: 'No channel' },
  { value: 'a', label: 'Alpha' },
  { value: 'b', label: 'Beta' },
];

const trigger = () => screen.getByRole('combobox', { name: 'Channel' });
const open = () => {
  fireEvent.keyDown(trigger(), { key: 'Enter' });
};
const choose = (label: string) => {
  open();
  fireEvent.keyDown(screen.getByRole('option', { name: label }), { key: 'Enter' });
};
const submitted = (form: HTMLFormElement) => new FormData(form).getAll('channel');

describe('Select', () => {
  it('shows the placeholder until something is chosen', () => {
    render(<Select aria-label="Channel" options={options.slice(1)} />);
    expect(trigger()).toHaveTextContent('Choose an option');
  });

  it.each([
    ['a', 'Alpha'],
    ['', 'No channel'],
  ])('has the label of "%s" in the HTML of the server', (value, label) => {
    expect(
      renderToString(<Select aria-label="Channel" options={options} value={value} />),
    ).toContain(label);
  });

  it('submits the chosen value once, including an empty one', () => {
    const onValueChange = vi.fn();
    render(
      <form data-testid="form">
        <Select
          aria-label="Channel"
          name="channel"
          options={options}
          defaultValue="a"
          onValueChange={onValueChange}
        />
      </form>,
    );
    const form = screen.getByTestId<HTMLFormElement>('form');
    expect(submitted(form)).toEqual(['a']);

    choose('No channel');
    expect(onValueChange).toHaveBeenLastCalledWith('');
    expect(trigger()).toHaveTextContent('No channel');
    expect(submitted(form)).toEqual(['']);
  });

  it('keeps the selection when the form is reset', async () => {
    const onValueChange = vi.fn();
    render(
      <form data-testid="form">
        <Select
          aria-label="Channel"
          name="channel"
          options={options}
          defaultValue="a"
          onValueChange={onValueChange}
        />
      </form>,
    );
    const form = screen.getByTestId<HTMLFormElement>('form');
    choose('Beta');
    onValueChange.mockClear();

    form.reset();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(onValueChange).not.toHaveBeenCalled();
    expect(trigger()).toHaveTextContent('Beta');
    expect(submitted(form)).toEqual(['b']);
  });

  it('says a value without an option is unavailable and still submits it', () => {
    render(
      <form data-testid="form">
        <Select aria-label="Channel" name="channel" options={options} value="gone" />
      </form>,
    );
    expect(trigger()).toHaveTextContent('Unavailable');
    expect(submitted(screen.getByTestId<HTMLFormElement>('form'))).toEqual(['gone']);
  });

  it('shows the placeholder for an empty value without an option', () => {
    render(<Select aria-label="Channel" options={options.slice(1)} value="" />);
    expect(trigger()).toHaveTextContent('Choose an option');
  });

  it('follows a controlled value', () => {
    const { rerender } = render(<Select aria-label="Channel" options={options} value="a" />);
    rerender(<Select aria-label="Channel" options={options} value="b" />);
    expect(trigger()).toHaveTextContent('Beta');
  });
});
