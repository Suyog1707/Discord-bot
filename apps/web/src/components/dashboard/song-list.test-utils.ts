/**
 * Shared by the song list tests: jsdom has no layout, so rows get a height and
 * the window can be "scrolled"; `fetch` answers from one function.
 */
import { act } from '@testing-library/react';
import { vi } from 'vitest';

import { toast } from '@/components/ui/toast';

export const ROW_HEIGHT = 60;

export const fetchMock = vi.fn<(url: string) => Promise<Response>>();

export function answer(data: unknown): Promise<Response> {
  return Promise.resolve({ json: () => Promise.resolve({ success: true, data }) } as Response);
}

export function refuse(message: string): Promise<Response> {
  const body = { success: false, error: { code: 'X', message } };
  return Promise.resolve({ json: () => Promise.resolve(body) } as Response);
}

export function setUpList(path: string): void {
  window.history.replaceState(null, '', path);
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(ROW_HEIGHT);
  // Without a height, any scroll looks like a bounce past the end.
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(1_000_000);
  vi.stubGlobal('scrollTo', () => undefined);
  // The list starts at the top of the page, so it moves up as the window scrolls.
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(
    () => ({ top: -window.scrollY }) as DOMRect,
  );
  vi.stubGlobal('scrollY', 0);
  vi.stubGlobal('fetch', fetchMock);
}

export function tearDownList(): void {
  act(() => {
    toast.dismiss();
  });
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
}

export function scrollWindow(top: number): void {
  vi.stubGlobal('scrollY', top);
  act(() => {
    window.dispatchEvent(new Event('scroll'));
  });
}

export const rowTitles = () =>
  [...document.querySelectorAll('li[data-index]')].map(
    (row) => row.querySelector('.font-medium')?.textContent ?? '',
  );
