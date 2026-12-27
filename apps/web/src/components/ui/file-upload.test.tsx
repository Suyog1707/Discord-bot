import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

import { FileUpload } from './file-upload';

const file = (name: string, type: string, size = 10) =>
  new File(['x'.repeat(size)], name, { type });

function setup(onFileChange = vi.fn()) {
  const { container } = render(
    <form aria-label="f">
      <FileUpload
        id="cover"
        name="cover"
        accept="image/*,.gif"
        maxBytes={100}
        onFileChange={onFileChange}
      />
    </form>,
  );
  const input = container.querySelector('input')!;
  // jsdom only accepts a real FileList, which tests cannot build.
  let assigned: unknown;
  Object.defineProperty(input, 'files', {
    configurable: true,
    get: () => assigned,
    set: (files) => {
      assigned = files;
    },
  });
  const drop = (dropped: File) =>
    fireEvent.drop(input.parentElement!, { dataTransfer: { files: [dropped] } });
  const pick = (picked: File) => {
    assigned = [picked];
    fireEvent.change(input);
  };
  return { container, input, drop, pick, onFileChange, assigned: () => assigned };
}

describe('FileUpload', () => {
  it('shows the chosen file and removes it', () => {
    const { pick, input, onFileChange } = setup();
    pick(file('a.png', 'image/png'));
    expect(screen.getByText('a.png')).toBeInTheDocument();
    expect(screen.getByText('10 B')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove' }));
    expect(screen.queryByText('a.png')).not.toBeInTheDocument();
    expect(input).toHaveFocus();
    expect(onFileChange).toHaveBeenLastCalledWith(null);
  });

  it('puts an accepted drop in the input', () => {
    const { drop, assigned } = setup();
    const dropped = file('a.png', 'image/png');
    drop(dropped);
    expect(assigned()).toEqual([dropped]);
    expect(screen.getByText('a.png')).toBeInTheDocument();
  });

  it('refuses a wrong type or an oversized file', () => {
    const { drop, pick, assigned } = setup();
    drop(file('a.txt', 'text/plain'));
    expect(screen.getByRole('alert')).toHaveTextContent('That file type is not accepted.');
    expect(assigned()).toBeUndefined();
    pick(file('big.png', 'image/png', 101));
    expect(screen.getByRole('alert')).toHaveTextContent('larger than 100 B');
    expect(screen.queryByText('big.png')).not.toBeInTheDocument();
  });

  it('leaves the type of a picked file to the picker', () => {
    const { pick } = setup();
    pick(file('a.txt', 'text/plain'));
    expect(screen.getByText('a.txt')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    ['*/*', 'a.bin', ''],
    ['application/json', 'a.json', ''],
  ])('accepts a drop for %s', (accept, name, type) => {
    const { container } = render(<FileUpload id="f" name="f" accept={accept} />);
    const input = container.querySelector('input')!;
    Object.defineProperty(input, 'files', { configurable: true, set: () => undefined });
    fireEvent.drop(input.parentElement!, { dataTransfer: { files: [file(name, type)] } });
    expect(screen.getByText(name)).toBeInTheDocument();
  });

  it('keeps the input named once a file is chosen', () => {
    const { pick, input } = setup();
    pick(file('a.png', 'image/png'));
    expect(input).toHaveAccessibleName('Chosen file: a.png');
  });

  it('clears when the form resets', () => {
    const { pick } = setup();
    pick(file('a.png', 'image/png'));
    act(() => {
      screen.getByRole<HTMLFormElement>('form').reset();
    });
    expect(screen.queryByText('a.png')).not.toBeInTheDocument();
  });
});
