import { expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';

import { TabLink, TabNav } from './tabs';

it('marks only the active tab as the current page', () => {
  render(
    <TabNav label="Library">
      <TabLink href="/a" active>
        Songs
      </TabLink>
      <TabLink href="/b" active={false}>
        Artists
      </TabLink>
    </TabNav>,
  );
  expect(screen.getByRole('navigation', { name: 'Library' })).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Songs' })).toHaveAttribute('aria-current', 'page');
  expect(screen.getByRole('link', { name: 'Artists' })).not.toHaveAttribute('aria-current');
});
