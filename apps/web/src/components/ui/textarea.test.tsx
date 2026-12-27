import { expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';

import { Textarea } from './textarea';

it('passes native props through', () => {
  render(<Textarea aria-label="Note" defaultValue="hello" maxLength={20} />);
  const box = screen.getByRole('textbox', { name: 'Note' });
  expect(box).toHaveValue('hello');
  expect(box).toHaveAttribute('maxlength', '20');
});
