'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useLayoutEffect, useRef } from 'react';

/**
 * Opens every newly visited page at its top. Rendered once, in the root layout.
 *
 * Next should do this itself, but it scrolls to the first element a page
 * renders. When a page brings scripts that are not loaded yet, that element is
 * a `<script>` which React has moved to `<head>`; Next finds nothing visible
 * beside it and does not scroll at all (layout-router.js,
 * `handlePotentialScroll`, Next 15.5). The old page's position then stays.
 *
 * Only a change of path counts, so search, sort and tabs never jump. Back and
 * forward are left to the browser, which restores the old position.
 */
export function ScrollToTop(): null {
  const pathname = usePathname();
  const shown = useRef(pathname);
  const restored = useRef<string | null>(null);

  useEffect(() => {
    const remember = () => {
      restored.current = window.location.pathname;
    };
    window.addEventListener('popstate', remember);
    return () => {
      window.removeEventListener('popstate', remember);
    };
  }, []);

  // Before paint, so the new page is never seen at the old position.
  useLayoutEffect(() => {
    if (shown.current === pathname) return;
    shown.current = pathname;
    const isRestored = restored.current === pathname;
    restored.current = null;
    if (isRestored || window.location.hash !== '') return;
    window.scrollTo({ top: 0, left: 0, behavior: 'instant' });
  }, [pathname]);

  return null;
}
