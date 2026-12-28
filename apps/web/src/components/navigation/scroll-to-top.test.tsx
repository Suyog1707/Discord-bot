import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { cameBackTo, ScrollToTop } from './scroll-to-top';

let pathname = '/a';
vi.mock('next/navigation', () => ({ usePathname: () => pathname }));

const scrollTo = vi.fn();

function open(path: string, how: 'link' | 'back' = 'link') {
  window.history.replaceState(null, '', path);
  if (how === 'back') window.dispatchEvent(new PopStateEvent('popstate'));
  pathname = window.location.pathname;
}

describe('ScrollToTop', () => {
  beforeEach(() => {
    vi.stubGlobal('scrollTo', scrollTo);
    scrollTo.mockClear();
    open('/a');
  });

  it('goes to the top on a new page, not on the first one', () => {
    const { rerender } = render(<ScrollToTop />);
    expect(scrollTo).not.toHaveBeenCalled();
    open('/b');
    rerender(<ScrollToTop />);
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, left: 0, behavior: 'instant' });
  });

  it('stays put when only the search changes, or for a link to a section', () => {
    const { rerender } = render(<ScrollToTop />);
    open('/a?q=song');
    rerender(<ScrollToTop />);
    open('/b#part');
    rerender(<ScrollToTop />);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it('leaves back and forward to the browser, but not the next link', () => {
    const { rerender } = render(<ScrollToTop />);
    open('/b', 'back');
    rerender(<ScrollToTop />);
    expect(scrollTo).not.toHaveBeenCalled();
    // Back within one page must not be taken for the next page's restore.
    open('/b?q=song', 'back');
    rerender(<ScrollToTop />);
    expect(cameBackTo('/b')).toBe(true);
    open('/c');
    rerender(<ScrollToTop />);
    expect(scrollTo).toHaveBeenCalledOnce();
    // Neither is a link to the page that Back had led to.
    open('/b');
    rerender(<ScrollToTop />);
    expect(cameBackTo('/b')).toBe(false);
    expect(scrollTo).toHaveBeenCalledTimes(2);
  });
});
