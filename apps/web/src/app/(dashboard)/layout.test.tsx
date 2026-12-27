import { lazy, startTransition, type ReactNode } from 'react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';

import DashboardLayout from './layout';

vi.mock('@/lib/auth/session', () => ({ requireUserOrRedirect: () => Promise.resolve({}) }));
vi.mock('@/components/dashboard/mini-player', () => ({ MiniPlayer: () => null }));
vi.mock('@/components/navigation/app-link', () => ({ AppLink: () => null }));
vi.mock('@/components/navigation/dashboard-nav', () => ({
  DashboardNav: () => null,
  LibraryTabs: () => null,
  MobileNav: () => null,
}));
vi.mock('@/components/navigation/sidebar-account', () => ({ SidebarAccount: () => null }));
vi.mock('@/components/theme/theme-toggle', () => ({ ThemeToggle: () => null }));
vi.mock('@/components/logo', () => ({ Logo: () => null, LogoMark: () => null }));

const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
beforeAll(() => {
  // act() would wait for the lazy node and hydrate in one go.
  environment.IS_REACT_ACT_ENVIRONMENT = false;
});
afterAll(() => {
  environment.IS_REACT_ACT_ENVIRONMENT = true;
});

const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));

it('hydrates while the page slot is still loading', async () => {
  const page = <p>Page</p>;
  const container = document.body.appendChild(document.createElement('div'));
  container.innerHTML = renderToString(await DashboardLayout({ children: page }));
  const main = container.querySelector('main');

  // Flight hands the slot over as a lazy node, not as a component type. It has
  // to resolve within a microtask: React then replays what suspended, while a
  // slower one makes it start again from the root, which hides the fault.
  const slot = lazy(() =>
    Promise.resolve({ default: page as unknown as () => ReactNode }),
  ) as unknown as ReactNode;
  const onRecoverableError = vi.fn();
  const tree = await DashboardLayout({ children: slot });
  startTransition(() => {
    hydrateRoot(container, tree, { onRecoverableError });
  });
  await wait(150);

  expect(onRecoverableError).not.toHaveBeenCalled();
  expect(container.querySelector('main')).toBe(main);
  expect(main).toHaveTextContent('Page');
});
