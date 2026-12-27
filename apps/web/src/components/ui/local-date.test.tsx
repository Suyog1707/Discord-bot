import { act, render } from '@testing-library/react';
import { hydrateRoot } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

import { formatDate, LocalDate } from './local-date';

describe('formatDate', () => {
  it('writes day, short month and year', () => {
    expect(formatDate(new Date('2026-12-23T12:00:00Z'), 'UTC')).toBe('23 Dec 2026');
    expect(formatDate(new Date('2026-09-01T12:00:00Z'), 'UTC')).toBe('1 Sep 2026');
  });

  it('uses the given time zone', () => {
    const date = new Date('2026-12-23T23:30:00Z');
    expect(formatDate(date, 'Asia/Kolkata')).toBe('24 Dec 2026');
    expect(formatDate(date, 'America/New_York')).toBe('23 Dec 2026');
  });
});

describe('LocalDate', () => {
  it('renders a time element with the exact instant', () => {
    const { container } = render(<LocalDate date="2026-12-23T12:00:00Z" />);
    const time = container.querySelector('time');
    expect(time).toHaveAttribute('dateTime', '2026-12-23T12:00:00.000Z');
    expect(time).toHaveTextContent('23 Dec 2026');
  });

  it('renders nothing for an invalid date', () => {
    const { container } = render(<LocalDate date="not a date" />);
    expect(container).toBeEmptyDOMElement();
  });

  it('renders UTC on the server, then the local day without a hydration error', async () => {
    const zone = process.env.TZ;
    process.env.TZ = 'Asia/Kolkata';
    const errors = vi.spyOn(console, 'error');
    const element = <LocalDate date="2026-12-23T23:30:00Z" />;
    const container = document.createElement('div');
    container.innerHTML = renderToString(element);
    expect(container).toHaveTextContent('23 Dec 2026');
    const root = await act(async () => {
      await Promise.resolve();
      return hydrateRoot(container, element);
    });
    expect(container).toHaveTextContent('24 Dec 2026');
    expect(errors).not.toHaveBeenCalled();
    act(() => {
      root.unmount();
    });
    errors.mockRestore();
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  });
});
