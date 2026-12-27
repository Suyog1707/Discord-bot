import { act, createEvent, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PlaysChart, ShowActiveTab, type PlaysDay } from './plays-chart';

/** `count` days ending on 31 Dec 2026; day n has n plays, the first has none. */
const days = (count: number): PlaysDay[] =>
  Array.from({ length: count }, (_, index) => ({
    date: new Date(Date.UTC(2026, 11, 31 - (count - 1 - index))).toISOString().slice(0, 10),
    plays: index,
  }));

const chart = () => screen.getByRole('application', { name: /Plays per day/u });
const reading = (container: HTMLElement) => container.querySelector('[aria-live="polite"]');
const columnsOf = (container: HTMLElement) => container.querySelectorAll('[data-slot="chart-day"]');

type Pointer = 'pointerDown' | 'pointerMove' | 'pointerOut' | 'pointerCancel';

/** jsdom drops the pointer fields of synthetic events, so they are defined on the event. */
function pointer(type: Pointer, target: Element, pointerType: 'mouse' | 'touch', clientX = 0) {
  const event = createEvent[type](target);
  Object.defineProperties(event, {
    pointerType: { value: pointerType },
    clientX: { value: clientX },
  });
  fireEvent(target, event);
}

/** A plot from x=100, 10px for each of seven days. */
function measured() {
  vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue({
    left: 100,
    width: 70,
  } as DOMRect);
}

const tooltipIn = (container: HTMLElement) =>
  container.querySelector('[data-slot="chart-tooltip"]');

afterEach(() => {
  vi.restoreAllMocks();
});

describe('PlaysChart', () => {
  it('follows a finger dragging sideways, and keeps the reading when it lifts', () => {
    measured();
    const { container } = render(<PlaysChart days={days(7)} />);
    expect(chart()).toHaveClass('touch-pan-y');

    pointer('pointerDown', chart(), 'touch', 105);
    expect(reading(container)).toHaveTextContent('0 plays, 25 Dec 2026');
    pointer('pointerMove', chart(), 'touch', 134);
    expect(reading(container)).toHaveTextContent('3 plays, 28 Dec 2026');
    pointer('pointerMove', chart(), 'touch', 500);
    expect(reading(container)).toHaveTextContent('6 plays, 31 Dec 2026');
    pointer('pointerOut', chart(), 'touch');
    expect(tooltipIn(container)).not.toBeNull();
  });

  it('drops a touch reading when the page scrolls instead or a tap lands elsewhere', () => {
    measured();
    const { container } = render(<PlaysChart days={days(7)} />);

    pointer('pointerDown', chart(), 'touch', 105);
    pointer('pointerCancel', chart(), 'touch');
    expect(tooltipIn(container)).toBeNull();

    pointer('pointerDown', chart(), 'touch', 105);
    pointer('pointerDown', document.body, 'touch');
    expect(tooltipIn(container)).toBeNull();
  });

  it('keeps a keyboard reading when the mouse leaves, but not a clicked one', () => {
    measured();
    const { container } = render(<PlaysChart days={days(7)} />);

    act(() => {
      chart().focus();
    });
    fireEvent.keyDown(chart(), { key: 'Home' });
    pointer('pointerOut', chart(), 'mouse');
    expect(tooltipIn(container)).not.toBeNull();

    pointer('pointerDown', chart(), 'mouse', 125);
    pointer('pointerOut', chart(), 'mouse');
    expect(tooltipIn(container)).toBeNull();
  });

  it('is one tab stop that the arrows, Home and End move through', () => {
    const { container } = render(<PlaysChart days={days(7)} />);
    expect(container.querySelectorAll('[tabindex]')).toHaveLength(1);
    expect(reading(container)).toHaveTextContent('');

    fireEvent.focus(chart());
    expect(reading(container)).toHaveTextContent('6 plays, 31 Dec 2026');
    fireEvent.keyDown(chart(), { key: 'ArrowLeft' });
    expect(reading(container)).toHaveTextContent('5 plays, 30 Dec 2026');
    fireEvent.keyDown(chart(), { key: 'Home' });
    expect(reading(container)).toHaveTextContent('0 plays, 25 Dec 2026');
    fireEvent.keyDown(chart(), { key: 'ArrowLeft' });
    expect(reading(container)).toHaveTextContent('0 plays, 25 Dec 2026');
    fireEvent.keyDown(chart(), { key: 'ArrowRight' });
    expect(reading(container)).toHaveTextContent('1 play, 26 Dec 2026');
    fireEvent.keyDown(chart(), { key: 'End' });
    fireEvent.keyDown(chart(), { key: 'ArrowRight' });
    expect(reading(container)).toHaveTextContent('6 plays, 31 Dec 2026');
    fireEvent.blur(chart());
    expect(reading(container)).toHaveTextContent('');
  });

  it('shows plays before the date for the day under the pointer, empty days too', () => {
    const { container } = render(<PlaysChart days={days(7)} />);
    const tooltip = () => container.querySelector('[data-slot="chart-tooltip"]');

    measured();
    pointer('pointerMove', chart(), 'mouse', 105);
    expect(tooltip()?.textContent).toBe('0 plays25 Dec 2026');
    pointer('pointerMove', chart(), 'mouse', 135);
    expect(tooltip()?.textContent).toBe('3 plays28 Dec 2026');
    pointer('pointerOut', chart(), 'mouse');
    expect(tooltip()).toBeNull();
  });

  it.each([7, 31, 91])('draws %i days and a table of every one', (count) => {
    const { container } = render(<PlaysChart days={days(count)} />);
    expect(columnsOf(container)).toHaveLength(count);
    expect(container.querySelectorAll('[data-slot="chart-column"]')).toHaveLength(count - 1);

    const rows = within(screen.getByRole('table', { hidden: true })).getAllByRole('row', {
      hidden: true,
    });
    expect(rows).toHaveLength(count + 1);
    expect(rows.at(-1)).toHaveTextContent(`31 Dec 2026${String(count - 1)}`);
    expect(screen.getByText('Days are in UTC')).toBeInTheDocument();
  });

  it('says so instead of drawing an empty plot', () => {
    render(<PlaysChart days={[{ date: '2026-12-31', plays: 0 }]} />);
    expect(screen.getByText('No plays in this period')).toBeInTheDocument();
    expect(screen.queryByRole('application')).toBeNull();
    expect(screen.queryByRole('table', { hidden: true })).toBeNull();
  });
});

describe('ShowActiveTab', () => {
  it('scrolls only the row, to centre the current tab', () => {
    const rect = (left: number, width: number) => ({ left, width }) as DOMRect;
    const boxes = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (
      this: Element,
    ) {
      return this.tagName === 'NAV' ? rect(0, 300) : rect(500, 100);
    });
    try {
      render(
        <ShowActiveTab tab="b">
          <nav aria-label="Server">
            <a href="#a">A</a>
            <a href="#b" aria-current="page">
              B
            </a>
          </nav>
        </ShowActiveTab>,
      );
      expect(screen.getByRole('navigation').scrollLeft).toBe(400);
    } finally {
      boxes.mockRestore();
    }
  });
});
