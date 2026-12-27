'use client';

import { useSyncExternalStore } from 'react';

/** "23 Dec 2026", in the given time zone or the runtime's own. Empty if invalid. */
export function formatDate(date: Date, timeZone?: string): string {
  if (Number.isNaN(date.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-US', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    ...(timeZone === undefined ? {} : { timeZone }),
  }).formatToParts(date);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? '';
  return `${part('day')} ${part('month')} ${part('year')}`;
}

const subscribe = () => () => undefined;

/**
 * A date in the reader's time zone. The server does not know it, so it renders
 * UTC and React swaps in the local day after hydration.
 */
export function LocalDate({
  date,
  className,
}: {
  date: Date | string;
  className?: string | undefined;
}) {
  const value = new Date(date);
  const text = useSyncExternalStore(
    subscribe,
    () => formatDate(value),
    () => formatDate(value, 'UTC'),
  );
  if (text === '') return null;
  return (
    <time dateTime={value.toISOString()} className={className}>
      {text}
    </time>
  );
}
