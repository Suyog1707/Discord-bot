import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';

import { Field } from './field';

function view(error?: string) {
  render(
    <Field id="name" label="Name" help="Shown to others" error={error}>
      {(control) => <input {...control} />}
    </Field>,
  );
  return screen.getByRole('textbox', { name: 'Name' });
}

describe('Field', () => {
  it('describes the control with the help', () => {
    const box = view();
    expect(box).toHaveAccessibleDescription('Shown to others');
    expect(box).not.toHaveAttribute('aria-invalid');
  });

  it('replaces the help with the error', () => {
    const box = view('Enter a name');
    expect(box).toHaveAccessibleDescription('Enter a name');
    expect(box).toHaveAttribute('aria-invalid', 'true');
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a name');
    expect(screen.queryByText('Shown to others')).not.toBeInTheDocument();
  });
});
