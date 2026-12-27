import { expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Music } from 'lucide-react';

import { EmptyState } from './empty-state';

it('shows the title, help and action', () => {
  render(
    <EmptyState icon={Music} title="Nothing yet" action={<button type="button">Add</button>}>
      Play a song first.
    </EmptyState>,
  );
  expect(screen.getByRole('heading', { name: 'Nothing yet' })).toBeInTheDocument();
  expect(screen.getByText('Play a song first.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Add' })).toBeInTheDocument();
});
