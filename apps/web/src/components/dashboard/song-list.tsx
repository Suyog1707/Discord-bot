'use client';

/**
 * The toolbar, states and rows shared by History, Favorites and Disliked.
 * Only the rows near the screen are in the document; the window scrolls.
 */
import { defaultRangeExtractor, useWindowVirtualizer, type Range } from '@tanstack/react-virtual';
import { SearchX, X, type LucideIcon } from 'lucide-react';
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentProps,
  type CSSProperties,
  type ReactNode,
  type Ref,
} from 'react';

import type { SongPages } from './use-song-pages';

import { Button } from '@/components/ui/button';
import { EmptyState } from '@/components/ui/empty-state';
import { SearchInput } from '@/components/ui/search-input';
import { Select } from '@/components/ui/select';
import type { SongSort } from '@/lib/song-sort';
import { cn } from '@/lib/utils';

/** Pass these on to the `TrackRow`. */
export interface SongRowProps {
  ref: Ref<HTMLElement>;
  style: CSSProperties;
  className: string | undefined;
  'data-index': number;
  'aria-setsize': number;
  'aria-posinset': number;
}

export interface SongRowContext {
  rowProps: SongRowProps;
  /** Call before removing this row by keyboard: focus goes to its neighbour. */
  moveFocus: () => void;
}

/** A click with no pointer behind it came from Enter or Space. */
export const fromKeyboard = (event: { detail: number }) => event.detail === 0;

export function RemoveSongButton({
  title,
  ...props
}: { title: string } & ComponentProps<'button'>) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      aria-label={`Remove ${title}`}
      data-remove
      {...props}
    >
      <X aria-hidden />
    </Button>
  );
}

/** Enough rows for a tall screen before the window has been measured. */
const FIRST_ROWS = 22;
const NEAR_END = 10;
/** Keeps a focused row clear of the bars fixed to the bottom of the screen. */
const ROW_CLASS = '**:scroll-mb-[calc(var(--bars,0px)+1rem)]';
const PLACED_CLASS = cn('absolute left-0 top-0 w-full', ROW_CLASS);
/** A row's height: on a narrow screen the date and length drop below the title. */
const rowHeight = () => (typeof window !== 'undefined' && window.innerWidth < 768 ? 76 : 60);
const subscribe = () => () => undefined;

export function SongList<T, S extends string = SongSort>({
  pages,
  keyOf,
  searchLabel,
  empty,
  lead,
  actions,
  note,
  renderRow,
}: {
  pages: SongPages<T, S>;
  /** Must be stable between renders. */
  keyOf: (row: T) => string;
  searchLabel: string;
  empty: { icon: LucideIcon; title: string; children: ReactNode };
  /** Before and after the count line. */
  lead?: ReactNode;
  /** `toList` puts focus back in the list, for an action that removes its own button. */
  actions?: (toList: () => void) => ReactNode;
  note?: ReactNode;
  renderRow: (row: T, context: SongRowContext) => ReactNode;
}) {
  const { rows, nextCursor, total, shown, query, pending, failure } = pages;
  const root = useRef<HTMLElement>(null);
  const settled = nextCursor === null && !pending && failure === null;
  const searching = query.q !== '' || shown.q !== '';
  const isEmpty = rows.length === 0 && settled && !searching;
  const noMatch = rows.length === 0 && settled && searching;

  // Where focus goes once the rows are drawn: a row, a row that a further page
  // has still to bring, or else the search box or the list itself.
  const [focus, setFocus] = useState<{ key: string | null } | { after: number } | null>(null);
  const toList = () => {
    setFocus({ key: null });
  };
  const moveFocus = (key: string) => {
    const index = rows.findIndex((row) => keyOf(row) === key);
    const neighbour = rows[index + 1] ?? rows[index - 1];
    setFocus({ key: neighbour === undefined ? null : keyOf(neighbour) });
  };

  const { loadingMore, focusRow } = pages;
  useEffect(() => {
    if (focusRow !== null) setFocus(focusRow);
  }, [focusRow]);
  useEffect(() => {
    if (focus === null) return;
    if ('after' in focus) {
      const added = rows[focus.after];
      if (added === undefined && loadingMore) return;
      // Unless the reader has moved on while the page was on its way.
      if (added !== undefined && document.activeElement === root.current) {
        setFocus({ key: keyOf(added) });
      } else {
        setFocus(null);
      }
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const apply = () => {
      // A closing dialog holds on to focus until it is gone.
      if (document.querySelector('[role="alertdialog"]') !== null) {
        timer = setTimeout(apply, 50);
        return;
      }
      const index = rows.findIndex((row) => keyOf(row) === focus.key);
      const target =
        root.current?.querySelector<HTMLElement>(`[data-index="${String(index)}"] [data-remove]`) ??
        root.current?.querySelector<HTMLElement>('input[type="search"]') ??
        root.current;
      target?.focus();
      setFocus(null);
    };
    timer = setTimeout(apply, 0);
    return () => {
      clearTimeout(timer);
    };
  }, [focus, keyOf, rows, loadingMore]);

  // The pressed button goes away, so a keyboard would be left on the page. Not
  // done for a pointer: focusing the search box opens a phone's keyboard.
  const retry = (keyboard: boolean) => {
    pages.retry();
    if (!keyboard) return;
    if (failure?.more === true) {
      // The search box would scroll back to the top.
      root.current?.focus({ preventScroll: true });
      setFocus({ after: rows.length });
    } else {
      toList();
    }
  };

  return (
    <section ref={root} tabIndex={-1} className="flex flex-col gap-3">
      <p role="status" className="sr-only">
        {pages.announcement}
      </p>

      {!isEmpty && (
        <>
          <div className="flex flex-wrap gap-2">
            <SearchInput
              value={query.q}
              onSearch={(q) => {
                pages.setQuery({ q });
              }}
              label={searchLabel}
              placeholder={searchLabel}
              className="min-w-56 flex-1"
            />
            <Select
              aria-label="Sort"
              options={pages.sortOptions}
              value={query.sort}
              onValueChange={(sort) => {
                pages.setQuery({ sort: sort as S });
              }}
              className="w-full sm:w-48"
            />
          </div>
          <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
              {lead}
              <p className="text-muted-foreground">
                {String(total)} {total === 1 ? 'song' : 'songs'}
                {shown.q !== '' && (total === 1 ? ' matches' : ' match')}
              </p>
            </div>
            {actions?.(toList)}
          </div>
          {note}
        </>
      )}

      {failure !== null && !failure.more && <LoadError message={failure.message} retry={retry} />}

      {isEmpty && (
        <EmptyState icon={empty.icon} title={empty.title}>
          {empty.children}
        </EmptyState>
      )}
      {noMatch && (
        <EmptyState
          icon={SearchX}
          title="No songs match"
          action={
            <Button
              type="button"
              variant="outline"
              onClick={(event) => {
                pages.setQuery({ q: '' });
                if (fromKeyboard(event)) toList();
              }}
            >
              Clear
            </Button>
          }
        />
      )}

      <Rows
        pages={pages}
        keyOf={keyOf}
        wanted={focus !== null && 'key' in focus ? focus.key : null}
        renderRow={(row, rowProps) =>
          renderRow(row, {
            rowProps,
            moveFocus: () => {
              moveFocus(keyOf(row));
            },
          })
        }
      />

      {pages.loadingMore && <p className="text-muted-foreground text-sm">Loading more songs…</p>}
      {failure?.more === true && <LoadError message={failure.message} retry={retry} />}
    </section>
  );
}

function LoadError({ message, retry }: { message: string; retry: (keyboard: boolean) => void }) {
  return (
    <div role="alert" className="flex flex-wrap items-center gap-3">
      <p className="text-destructive text-sm">{message}</p>
      <Button
        type="button"
        size="sm"
        variant="outline"
        onClick={(event) => {
          retry(fromKeyboard(event));
        }}
      >
        Try again
      </Button>
    </div>
  );
}

function Rows<T, S extends string>({
  pages,
  keyOf,
  wanted,
  renderRow,
}: {
  pages: SongPages<T, S>;
  keyOf: (row: T) => string;
  /** A row about to be focused, which must be drawn however far away it is. */
  wanted: string | null;
  renderRow: (row: T, props: SongRowProps) => ReactNode;
}) {
  const { rows, nextCursor, total, pending, failure, loadMore } = pages;
  const list = useRef<HTMLOListElement>(null);
  const [margin, setMargin] = useState(0);
  const [focused, setFocused] = useState<string | null>(null);
  // The server and the hydrating render draw the same first rows, wherever the
  // browser has scrolled to in the meantime. They flow normally until then: the
  // server cannot know how tall a row is on this screen.
  const hydrated = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );

  const getItemKey = useCallback(
    (index: number) => {
      const row = rows[index];
      return row === undefined ? index : keyOf(row);
    },
    [rows, keyOf],
  );
  const rangeExtractor = useCallback(
    (range: Range) => {
      if (!hydrated) {
        return Array.from({ length: Math.min(range.count, FIRST_ROWS) }, (_, index) => index);
      }
      const indexes = defaultRangeExtractor(range);
      // The row holding focus stays, or focus would drop to the page.
      const held = rows.flatMap((row, index) => {
        const key = keyOf(row);
        return key === focused || key === wanted ? [index] : [];
      });
      return [...new Set([...indexes, ...held])].sort((a, b) => a - b);
    },
    [hydrated, focused, wanted, rows, keyOf],
  );

  const virtualizer = useWindowVirtualizer<HTMLElement>({
    count: rows.length,
    estimateSize: rowHeight,
    overscan: 8,
    scrollMargin: margin,
    getItemKey,
    rangeExtractor,
    initialRect: { width: 1024, height: 800 },
  });

  const measure = useCallback(() => {
    if (list.current === null) return;
    setMargin(Math.round(list.current.getBoundingClientRect().top + window.scrollY));
  }, []);
  // Anything above the list may have changed height since the last render.
  useLayoutEffect(measure);
  useEffect(() => {
    window.addEventListener('resize', measure);
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    observer?.observe(document.body);
    return () => {
      window.removeEventListener('resize', measure);
      observer?.disconnect();
    };
  }, [measure]);

  const end = virtualizer.range?.endIndex ?? 0;
  useEffect(() => {
    if (end >= rows.length - NEAR_END) loadMore();
  }, [end, rows.length, nextCursor, pending, failure, loadMore]);

  return (
    <ol
      ref={list}
      aria-busy={pending}
      className={cn('relative -mx-2 transition-opacity', pending && 'opacity-50')}
      // Until then, keep roughly the full height, or a reload far down the page
      // would have nowhere to scroll back to.
      style={hydrated ? { height: virtualizer.getTotalSize() } : { minHeight: rows.length * 60 }}
      onFocus={(event) => {
        const index = event.target.closest<HTMLElement>('[data-index]')?.dataset.index;
        const row = rows[Number(index)];
        setFocused(row === undefined ? null : keyOf(row));
      }}
      onBlur={(event) => {
        // No new target means the window itself lost focus.
        const next = event.relatedTarget;
        if (next !== null && !event.currentTarget.contains(next)) setFocused(null);
      }}
    >
      {virtualizer.getVirtualItems().map((item) => {
        const row = rows[item.index];
        if (row === undefined) return null;
        return (
          <Fragment key={item.key}>
            {renderRow(row, {
              ref: virtualizer.measureElement,
              style: hydrated ? { transform: `translateY(${String(item.start - margin)}px)` } : {},
              className: hydrated ? PLACED_CLASS : ROW_CLASS,
              'data-index': item.index,
              'aria-setsize': total,
              'aria-posinset': item.index + 1,
            })}
          </Fragment>
        );
      })}
    </ol>
  );
}
