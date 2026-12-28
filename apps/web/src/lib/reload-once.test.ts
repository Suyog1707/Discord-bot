import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { reloadPage, shouldReload } from './reload-once';

const reload = vi.fn();

beforeEach(() => {
  window.sessionStorage.clear();
  reload.mockReset();
  vi.stubGlobal('location', { reload });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('reload once', () => {
  it('reloads for a browser error, but not again within a minute', () => {
    expect(shouldReload({}, 1_000_000)).toBe(true);
    expect(reloadPage(1_000_000)).toBe(true);
    expect(reload).toHaveBeenCalledOnce();
    expect(shouldReload({}, 1_030_000)).toBe(false);
    expect(shouldReload({}, 1_061_000)).toBe(true);
  });

  it('leaves server errors on screen', () => {
    expect(shouldReload({ digest: '123' }, 1_000_000)).toBe(false);
  });

  it('never reloads when it cannot remember having done so', () => {
    const blocked = () => {
      throw new Error('storage is blocked');
    };
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked);
    expect(shouldReload({}, 1_000_000)).toBe(false);
    expect(reloadPage(1_000_000)).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });
});
