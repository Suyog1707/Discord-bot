'use client';

import {
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from 'react';

import { formatDate } from '@/components/ui/local-date';
import { cn } from '@/lib/utils';

export interface PlaysDay {
  /** UTC calendar date, `YYYY-MM-DD`. */
  readonly date: string;
  readonly plays: number;
}

// The dates are UTC days, so they are written in UTC on the server and here alike.
const dayLabel = (date: string) => formatDate(new Date(`${date}T00:00:00Z`), 'UTC');
const playsLabel = (plays: number) => `${String(plays)} play${plays === 1 ? '' : 's'}`;

/** 0 and two or three round whole numbers, the last one at or above `max`. */
function axisTicks(max: number): number[] {
  let scale = 1;
  for (;;) {
    for (const base of [1, 2, 5]) {
      const step = base * scale;
      const count = Math.ceil(max / step);
      if (count <= 3) {
        return Array.from({ length: Math.max(count, 2) + 1 }, (_, index) => index * step);
      }
    }
    scale *= 10;
  }
}

/** Plays per UTC day as columns, with a reading for one day and the same data as a table. */
export function PlaysChart({ days }: { days: readonly PlaysDay[] }) {
  const [active, setActive] = useState<number | null>(null);
  const plot = useRef<HTMLDivElement>(null);
  // Whether the focus came with a pointer: a keyboard reading outlives the mouse.
  const pointed = useRef(false);
  const reading = active !== null;

  // A finger lifting does not blur everywhere, so a tap elsewhere closes the reading.
  useEffect(() => {
    if (!reading) return;
    const close = (event: Event) => {
      if (!plot.current?.contains(event.target as Node)) setActive(null);
    };
    document.addEventListener('pointerdown', close);
    return () => {
      document.removeEventListener('pointerdown', close);
    };
  }, [reading]);

  if (days.every((day) => day.plays === 0)) {
    return <p className="text-muted-foreground">No plays in this period</p>;
  }

  const last = days.length - 1;
  const ticks = axisTicks(Math.max(...days.map((day) => day.plays)));
  const top = ticks.at(-1) ?? 1;
  // Days can shrink while a pointer or focus still names one.
  const index = active === null ? null : Math.min(active, last);
  const day = index === null ? undefined : days[index];
  // Three at most, so they fit a phone. An even count has no day in the middle.
  const labelled =
    days.length > 2 && days.length % 2 === 1 ? [0, last / 2, last] : [...new Set([0, last])];

  // By position over the whole plot: a column can be 3px wide, and a dragging
  // finger keeps reporting to the element it started on.
  function point(event: PointerEvent<HTMLDivElement>) {
    const box = event.currentTarget.getBoundingClientRect();
    if (box.width <= 0) return;
    const position = Math.floor(((event.clientX - box.left) / box.width) * days.length);
    setActive(Math.min(Math.max(position, 0), last));
  }

  function move(event: KeyboardEvent) {
    pointed.current = false;
    const from = index ?? last;
    const to =
      event.key === 'ArrowLeft'
        ? Math.max(from - 1, 0)
        : event.key === 'ArrowRight'
          ? Math.min(from + 1, last)
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? last
              : null;
    if (event.key === 'Escape') setActive(null);
    if (to === null) return;
    event.preventDefault();
    setActive(to);
  }

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex gap-2 text-xs">
        {/* Room above the plot, so the reading never covers a column. */}
        <div aria-hidden className="text-muted-foreground relative mt-14 h-40 tabular-nums">
          {/* The widest number gives the column its width. */}
          <span className="invisible">{String(top)}</span>
          {ticks.map((tick) => (
            <span
              key={tick}
              className="absolute right-0 translate-y-1/2 leading-none"
              style={{ bottom: `${String((tick / top) * 100)}%` }}
            >
              {String(tick)}
            </span>
          ))}
        </div>
        <div className="relative min-w-0 flex-1 pt-14">
          {day !== undefined && index !== null && (
            <div
              aria-hidden
              data-slot="chart-tooltip"
              className="bg-popover text-popover-foreground border-border pointer-events-none absolute top-0 flex w-32 flex-col items-center rounded-lg border px-2 py-1 shadow-md"
              // Centred on the day, held inside the chart at both ends.
              style={{
                left: `clamp(0px, calc(${String(((index + 0.5) / days.length) * 100)}% - 4rem), calc(100% - 8rem))`,
              }}
            >
              <span className="text-sm font-semibold">{playsLabel(day.plays)}</span>
              <span className="text-muted-foreground">{dayLabel(day.date)}</span>
            </div>
          )}
          <div
            ref={plot}
            // One tab stop for the whole chart; the arrows move between days.
            role="application"
            aria-label="Plays per day chart. Arrow keys, Home and End move between days."
            tabIndex={0}
            // `pan-y` leaves page scrolling to the browser and sideways drags to us.
            className="relative h-40 touch-pan-y touch-pinch-zoom"
            onKeyDown={move}
            onFocus={() => {
              setActive((current) => current ?? last);
            }}
            onBlur={() => {
              pointed.current = false;
              setActive(null);
            }}
            onPointerDown={(event) => {
              pointed.current = true;
              point(event);
            }}
            onPointerMove={point}
            // The browser took the gesture to scroll the page.
            onPointerCancel={() => {
              setActive(null);
            }}
            // A finger lifting also "leaves"; a tapped reading stays.
            onPointerLeave={(event) => {
              const keys = document.activeElement === event.currentTarget && !pointed.current;
              if (event.pointerType !== 'touch' && !keys) setActive(null);
            }}
          >
            {ticks.map((tick) => (
              <span
                key={tick}
                aria-hidden
                className="border-border absolute inset-x-0 border-t"
                style={{ bottom: `${String((tick / top) * 100)}%` }}
              />
            ))}
            <div aria-hidden className="absolute inset-0 flex">
              {days.map((entry, position) => (
                <span
                  key={entry.date}
                  data-slot="chart-day"
                  data-active={position === index ? '' : undefined}
                  className={cn(
                    'data-active:bg-accent relative flex h-full min-w-0 flex-1 items-end justify-center',
                    days.length > 45 ? 'px-[0.5px]' : 'px-px',
                  )}
                >
                  {entry.plays > 0 && (
                    <span
                      data-slot="chart-column"
                      className="bg-brand block min-h-0.5 w-full max-w-6 rounded-t-[4px]"
                      style={{ height: `${String((entry.plays / top) * 100)}%` }}
                    />
                  )}
                </span>
              ))}
            </div>
          </div>
          <div aria-hidden className="text-muted-foreground mt-2 flex justify-between gap-2">
            {labelled.map((position) => (
              <span key={position} className="whitespace-nowrap">
                {dayLabel(days[position]?.date ?? '')}
              </span>
            ))}
          </div>
        </div>
      </div>
      <p aria-live="polite" className="sr-only">
        {day === undefined ? '' : `${playsLabel(day.plays)}, ${dayLabel(day.date)}`}
      </p>
      <p className="text-muted-foreground text-sm">Days are in UTC</p>
      <details>
        {/* Not flex: that would drop the open and closed triangle. */}
        <summary className="w-fit cursor-pointer py-3 text-sm font-semibold">Show as table</summary>
        <table className="w-full max-w-sm text-sm tabular-nums">
          <caption className="sr-only">Plays per day</caption>
          <thead>
            <tr className="border-border border-b">
              <th scope="col" className="py-1.5 text-left font-semibold">
                Date
              </th>
              <th scope="col" className="py-1.5 text-right font-semibold">
                Plays
              </th>
            </tr>
          </thead>
          <tbody>
            {days.map((entry) => (
              <tr key={entry.date} className="border-border border-b">
                <td className="py-1.5">{dayLabel(entry.date)}</td>
                <td className="py-1.5 text-right">{String(entry.plays)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </div>
  );
}

/**
 * Brings the current tab of a scrolling tab row into view. Only the row moves:
 * `scrollIntoView` would scroll the page as well.
 */
export function ShowActiveTab({ tab, children }: { tab: string | null; children: ReactNode }) {
  const wrapper = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const current = wrapper.current?.querySelector('[aria-current="page"]');
    const row = current?.parentElement;
    if (!current || !row) return;
    const box = row.getBoundingClientRect();
    const own = current.getBoundingClientRect();
    row.scrollLeft += own.left - box.left - (box.width - own.width) / 2;
  }, [tab]);

  return (
    <div ref={wrapper} className="min-w-0">
      {children}
    </div>
  );
}
