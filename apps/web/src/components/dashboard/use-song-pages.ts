'use client';

/**
 * Client state of a paged song list: the query, the rows loaded so far, and
 * removals that can be taken back. The server renders the first page; search,
 * sort and further pages come from the JSON API.
 */
import { unstable_rethrow, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import type { ApiResponse } from '@discord-music/shared';

import { cameBackTo } from '@/components/navigation/scroll-to-top';
import { toast } from '@/components/ui/toast';
import { errorResult } from '@/lib/action-result';
import { DEFAULT_SORT, parseSongQuery, SONG_SORT_OPTIONS, type SongSort } from '@/lib/song-sort';

export interface SongQuery<S extends string = SongSort> {
  readonly q: string;
  readonly sort: S;
}

/** The orders a list can be shown in. */
export interface SortSet<S extends string> {
  readonly parse: (params: {
    readonly q?: string | undefined;
    readonly sort?: string | undefined;
  }) => SongQuery<S>;
  readonly defaultSort: S;
  readonly options: readonly { readonly value: S; readonly label: string }[];
}

const SONG_SORT_SET: SortSet<SongSort> = {
  parse: parseSongQuery,
  defaultSort: DEFAULT_SORT,
  options: SONG_SORT_OPTIONS,
};

export interface SongPage<T> {
  readonly items: readonly T[];
  readonly nextCursor: string | null;
  readonly total?: number | undefined;
}

interface Failed {
  readonly status: 'error';
  readonly message: string;
}
/** What a removing server action reports. */
export type TakeOutOutcome =
  { readonly status: 'done'; readonly undoToken: string | null } | Failed;
/** What a restoring or deleting server action reports. */
export type ChangeOutcome = { readonly status: 'done' } | Failed;

export interface Removal<T> {
  readonly items: readonly T[];
  /** The server deleted them: only answers already on their way may still list them. */
  confirm: (some?: readonly string[]) => void;
  /** Put rows back where they were. */
  restore: (some?: readonly T[]) => void;
  /** Move focus to this row, unless the reader has put it somewhere meanwhile. */
  focus: (row: T) => void;
}

interface Loaded<T, S extends string> {
  readonly rows: readonly T[];
  readonly nextCursor: string | null;
  /** Songs matching the query. */
  readonly total: number;
  /** Songs in the whole list, once a load without a search has told us. */
  readonly fullTotal: number | null;
  readonly shown: SongQuery<S>;
  /** Which first-page load the rows came from; 0 for the server's. */
  readonly load: number;
}

interface Failure {
  readonly message: string;
  readonly more: boolean;
}

const PAGE_SIZE = 50;

/** How a list on screen hears about a removal made before its page was left. */
interface Mounted {
  /** The server has removed these songs. */
  readonly confirm: (keys: readonly string[]) => void;
  /** These songs are back. */
  readonly restore: (rows: readonly unknown[]) => void;
}
const mounted = new Map<string, Set<Mounted>>();

/** Where each list's page was scrolled to when it was left. */
const leftAt = new Map<string, number>();

/**
 * What a list had loaded past its first page when it was left, so that Back
 * finds the page as long as it was and the browser can return to the old place.
 */
interface Left {
  readonly loaded: Loaded<unknown, string>;
  readonly rank: ReadonlyMap<string, number>;
  /** As in the hook; `Infinity` while the server has not answered. */
  readonly removed: ReadonlyMap<string, number>;
  /** The newest first page from the server; a different one makes this stale. */
  readonly initial: SongPage<unknown>;
  readonly path: string;
  readonly version: string;
}
const leftLists = new Map<string, Left>();
const MAX_LEFT = 5;

const sameQuery = <S extends string>(a: SongQuery<S>, b: SongQuery<S>) =>
  a.q === b.q && a.sort === b.sort;

/**
 * The rows to go on with, if the server still says what it said when the list
 * was left, or now says what the list already showed: its own removals reach
 * the server's render later. Any other change shows in the total or first page.
 */
function leftList<T, S extends string>(
  endpoint: string,
  version: string,
  keyOf: (row: T) => string,
  initial: SongPage<T>,
  initialQuery: SongQuery<S>,
  sorts: SortSet<S>,
): (Pick<Left, 'rank' | 'removed'> & { loaded: Loaded<T, S> }) | null {
  const left = leftLists.get(endpoint);
  if (left?.version !== version) return null;
  const loaded = left.loaded as Loaded<T, S>;
  const before = left.initial as SongPage<T>;
  const startsWith = (rows: readonly T[]) =>
    initial.items.every((now, index) => {
      const row = rows[index];
      return row !== undefined && keyOf(now) === keyOf(row);
    });
  const same =
    (before.total === initial.total &&
      before.items.length === initial.items.length &&
      startsWith(before.items)) ||
    (sameQuery(loaded.shown, initialQuery) &&
      loaded.total === initial.total &&
      startsWith(loaded.rows));
  // On Back the address is already the list's own, with a search or sort the
  // server's render may not have. After a link it is still the page before.
  const wanted = window.location.pathname === left.path ? urlQuery(sorts) : initialQuery;
  return same && sameQuery(loaded.shown, wanted) ? { ...left, loaded } : null;
}

function urlQuery<S extends string>(sorts: SortSet<S>): SongQuery<S> {
  return sorts.parse(Object.fromEntries(new URLSearchParams(window.location.search)));
}

function params<S extends string>(query: SongQuery<S>, sorts: SortSet<S>): URLSearchParams {
  const search = new URLSearchParams();
  if (query.q !== '') search.set('q', query.q);
  if (query.sort !== sorts.defaultSort) search.set('sort', query.sort);
  return search;
}

function writeUrl<S extends string>(query: SongQuery<S>, sorts: SortSet<S>): void {
  const search = params(query, sorts).toString();
  const path = window.location.pathname;
  // `null` state, so Next keeps its own history entry and sees the new URL.
  window.history.replaceState(null, '', search === '' ? path : `${path}?${search}`);
}

async function fetchPage<T>(url: string, signal: AbortSignal): Promise<SongPage<T>> {
  let body: ApiResponse<SongPage<T>>;
  try {
    const response = await fetch(url, { signal });
    body = (await response.json()) as ApiResponse<SongPage<T>>;
  } catch {
    throw new Error('Could not load your songs.');
  }
  if (!body.success) throw new Error(body.error.message);
  return body.data;
}

export function useSongPages<T, S extends string = SongSort>({
  endpoint,
  keyOf,
  initial,
  initialQuery,
  sorts = SONG_SORT_SET as unknown as SortSet<S>,
  version = '',
}: {
  endpoint: string;
  /** Must be stable between renders. */
  keyOf: (row: T) => string;
  initial: SongPage<T>;
  initialQuery: SongQuery<S>;
  /** Must be stable between renders. Without it, the song lists' orders. */
  sorts?: SortSet<S>;
  /** Changes when the server's songs did in a way the first page may not show. */
  version?: string;
}) {
  // Empty on the server and while hydrating: only a list left earlier fills it.
  const [left] = useState(() => leftList(endpoint, version, keyOf, initial, initialQuery, sorts));
  const [loaded, setLoaded] = useState<Loaded<T, S>>(() =>
    left !== null
      ? { ...left.loaded, load: 0 }
      : {
          rows: initial.items,
          nextCursor: initial.nextCursor,
          total: initial.total ?? initial.items.length,
          fullTotal: initialQuery.q === '' ? (initial.total ?? initial.items.length) : null,
          shown: initialQuery,
          load: 0,
        },
  );
  const current = useRef(loaded);
  const commit = useCallback((change: (state: Loaded<T, S>) => Loaded<T, S>) => {
    current.current = change(current.current);
    setLoaded(current.current);
  }, []);

  const [query, setQueryState] = useState(loaded.shown);
  const queryRef = useRef(loaded.shown);
  const [pending, setPendingState] = useState(false);
  const pendingRef = useRef(false);
  const setPending = (next: boolean) => {
    pendingRef.current = next;
    setPendingState(next);
  };
  const [failure, setFailureState] = useState<Failure | null>(null);
  const failureRef = useRef<Failure | null>(null);
  const setFailure = (next: Failure | null) => {
    failureRef.current = next;
    setFailureState(next);
  };
  const [loadingMore, setLoadingMoreState] = useState(false);
  const moreRef = useRef(false);
  const setLoadingMore = (next: boolean) => {
    moreRef.current = next;
    setLoadingMoreState(next);
  };
  const [announcement, setAnnouncement] = useState('');
  /** The row the list should focus next; a new object each time. */
  const [focusRow, setFocusRow] = useState<{ readonly key: string } | null>(null);
  /** Whether further pages were added to the first. */
  const extended = useRef(left !== null);
  const alive = useRef(true);

  const controller = useRef<AbortController | null>(null);
  /** Counts first-page loads, so late answers and old positions are recognised. */
  const generation = useRef(0);
  /** Server order of every row seen, to put a removed one back. */
  const rank = useRef<Map<string, number> | null>(null);
  rank.current ??= new Map(left?.rank ?? initial.items.map((row, index) => [keyOf(row), index]));
  /** Removed keys, with the last generation whose answers may still list them. */
  const removed = useRef<Map<string, number> | null>(null);
  removed.current ??= new Map(
    // Answers to this visit's own loads are newer than what was confirmed before it.
    [...(left?.removed ?? [])].map(([key, until]) => [key, until === Infinity ? until : 0]),
  );
  const removedKeys = removed.current;

  const visible = (items: readonly T[], at: number) =>
    items.filter((row) => at > (removedKeys.get(keyOf(row)) ?? -1));

  const pageUrl = (of: SongQuery<S>, cursor?: string) => {
    const search = params(of, sorts);
    if (cursor !== undefined) search.set('cursor', cursor);
    search.set('limit', String(PAGE_SIZE));
    return `${endpoint}?${search.toString()}`;
  };

  const load = (next: SongQuery<S>) => {
    controller.current?.abort();
    const abort = new AbortController();
    controller.current = abort;
    const at = ++generation.current;
    queryRef.current = next;
    setQueryState(next);
    setPending(true);
    setFailure(null);
    setLoadingMore(false);

    fetchPage<T>(pageUrl(next), abort.signal).then(
      (page) => {
        if (at !== generation.current) return;
        const rows = visible(page.items, at);
        const total = (page.total ?? page.items.length) - (page.items.length - rows.length);
        rank.current = new Map(rows.map((row, index) => [keyOf(row), index]));
        commit((state) => ({
          rows,
          nextCursor: page.nextCursor,
          total,
          fullTotal: next.q === '' ? total : state.fullTotal,
          shown: next,
          load: at,
        }));
        extended.current = false;
        setPending(false);
        const noun = total === 1 ? 'song' : 'songs';
        const verb = next.q === '' ? '' : total === 1 ? ' matches' : ' match';
        setAnnouncement(`${String(total)} ${noun}${verb}`);
      },
      (cause: unknown) => {
        if (at !== generation.current || abort.signal.aborted) return;
        setPending(false);
        setFailure({ message: (cause as Error).message, more: false });
      },
    );
  };

  const loadMore = () => {
    const { nextCursor, shown } = current.current;
    if (nextCursor === null || pendingRef.current || moreRef.current) return;
    if (failureRef.current !== null) return;
    const abort = new AbortController();
    controller.current = abort;
    setLoadingMore(true);
    const at = generation.current;

    fetchPage<T>(pageUrl(shown, nextCursor), abort.signal).then(
      (page) => {
        if (at !== generation.current || abort.signal.aborted) return;
        setLoadingMore(false);
        extended.current = true;
        commit((state) => {
          const seen = new Set(state.rows.map(keyOf));
          const added = visible(page.items, at).filter((row) => !seen.has(keyOf(row)));
          const ranks = rank.current ?? new Map<string, number>();
          for (const row of added) ranks.set(keyOf(row), ranks.size);
          return {
            ...state,
            rows: [...state.rows, ...added],
            // A cursor that goes nowhere would be asked for again and again.
            nextCursor:
              added.length === 0 && page.nextCursor === nextCursor ? null : page.nextCursor,
          };
        });
      },
      (cause: unknown) => {
        if (at !== generation.current || abort.signal.aborted) return;
        setLoadingMore(false);
        setFailure({ message: (cause as Error).message, more: true });
      },
    );
  };

  const count = (
    state: Loaded<T, S>,
    rows: readonly T[],
    change: number,
    fullChange = change,
  ): Loaded<T, S> => ({
    ...state,
    rows,
    total: Math.max(state.total + change, 0),
    fullTotal: state.fullTotal === null ? null : Math.max(state.fullTotal + fullChange, 0),
  });

  /** Put rows back where they were. False when their places are not known. */
  const putBack = (some: readonly T[]): boolean => {
    const places = rank.current;
    if (pendingRef.current || !some.every((row) => places?.has(keyOf(row)))) return false;
    const order = (row: T) => places?.get(keyOf(row)) ?? 0;
    commit((state) => {
      const seen = new Set(state.rows.map(keyOf));
      const back = some.filter((row) => !seen.has(keyOf(row)));
      const rows = [...state.rows, ...back].sort((a, b) => order(a) - order(b));
      return count(state, rows, back.length);
    });
    return true;
  };

  /** A removal from an earlier visit went through. */
  function confirmHere(keys: readonly string[]): void {
    for (const key of keys) removedKeys.set(key, generation.current);
    const gone = new Set(keys);
    // A list that was taken up again already left these songs out.
    if (extended.current && !current.current.rows.some((row) => gone.has(keyOf(row)))) return;
    load(queryRef.current);
  }

  /** Songs removed on an earlier visit are back. */
  function restoreHere(rows: readonly T[]): void {
    for (const row of rows) removedKeys.delete(keyOf(row));
    if (!putBack(rows)) load(queryRef.current);
  }

  // Listeners and effects outlive renders, so they call the latest functions.
  const latest = useRef({ load, loadMore, confirmHere, restoreHere, takeOver });
  latest.current = { load, loadMore, confirmHere, restoreHere, takeOver };
  const stableLoadMore = useCallback(() => {
    latest.current.loadMore();
  }, []);

  const setQuery = (patch: Partial<SongQuery<S>>) => {
    const next = sorts.parse({ ...queryRef.current, ...patch });
    if (sameQuery(next, queryRef.current) && failureRef.current === null) return;
    writeUrl(next, sorts);
    load(next);
  };

  // The URL can differ from what was rendered: Back restores an older render,
  // and a link to this page changes only the query.
  const path = useRef<string | null>(null);
  const searchParams = useSearchParams();
  useEffect(() => {
    path.current ??= window.location.pathname;
    const follow = () => {
      if (window.location.pathname !== path.current) return;
      const next = urlQuery(sorts);
      const dropped = pendingRef.current && controller.current?.signal.aborted === true;
      if (!sameQuery(next, queryRef.current) || dropped) latest.current.load(next);
    };
    follow();
    window.addEventListener('popstate', follow);
    return () => {
      window.removeEventListener('popstate', follow);
    };
  }, [searchParams, sorts]);

  // The browser restores the place on Back, but a page that had to be loaded
  // again was too short at that moment.
  useLayoutEffect(() => {
    const place = leftAt.get(endpoint);
    if (place !== undefined && cameBackTo(window.location.pathname)) {
      window.scrollTo({ top: place, left: 0, behavior: 'instant' });
    }
    // Kept as it happens: on leaving, the next page has already moved it.
    let at = window.scrollY;
    const follow = () => {
      at = window.scrollY;
    };
    window.addEventListener('scroll', follow, { passive: true });
    return () => {
      window.removeEventListener('scroll', follow);
      leftAt.set(endpoint, at);
    };
  }, [endpoint]);

  const seenInitial = useRef(initial);
  useEffect(() => {
    alive.current = true;
    const home = window.location.pathname;
    const self: Mounted = {
      confirm: (keys) => {
        latest.current.confirmHere(keys);
      },
      restore: (rows) => {
        latest.current.restoreHere(rows as readonly T[]);
      },
    };
    const lists = mounted.get(endpoint) ?? new Set();
    mounted.set(endpoint, lists.add(self));
    return () => {
      alive.current = false;
      leftLists.delete(endpoint);
      if (extended.current && !pendingRef.current) {
        leftLists.set(endpoint, {
          loaded: current.current,
          rank: rank.current ?? new Map<string, number>(),
          removed: removed.current ?? new Map<string, number>(),
          initial: seenInitial.current,
          path: home,
          version,
        });
        const [oldest] = leftLists.keys();
        if (leftLists.size > MAX_LEFT && oldest !== undefined) leftLists.delete(oldest);
      }
      lists.delete(self);
      controller.current?.abort();
      // The aborted page will not report back, and StrictMode mounts again.
      setLoadingMore(false);
    };
    // `setLoadingMore` only writes a ref and state, so any render's will do.
  }, [endpoint, version]);

  /**
   * A later `initial` carries what changed elsewhere. It is taken over only
   * when that cannot drop a loaded page or bring back a removed row.
   */
  function takeOver(): void {
    if (seenInitial.current === initial) return;
    seenInitial.current = initial;
    const { shown } = current.current;
    if (extended.current || moreRef.current || pendingRef.current) return;
    if (failureRef.current !== null) return;
    if (!sameQuery(initialQuery, shown) || !sameQuery(initialQuery, queryRef.current)) return;
    if ([...removedKeys.values()].includes(Infinity)) return;
    // It lists a removed song: rendered before the removal, or the song is
    // back. Only a fresh answer can tell. A load does not change `initial`, so
    // this runs once for each.
    if (initial.items.some((row) => removedKeys.has(keyOf(row)))) {
      latest.current.load(queryRef.current);
      return;
    }
    const rows = visible(initial.items, ++generation.current);
    const total = (initial.total ?? initial.items.length) - (initial.items.length - rows.length);
    // When rows were only added at the end, as after a removal, the old
    // positions still hold, so an Undo can put its row straight back.
    const appended = current.current.rows.every((row, index) => {
      const next = rows[index];
      return next !== undefined && keyOf(next) === keyOf(row);
    });
    const ranks = appended
      ? (rank.current ?? new Map<string, number>())
      : new Map<string, number>();
    for (const row of rows) if (!ranks.has(keyOf(row))) ranks.set(keyOf(row), ranks.size);
    rank.current = ranks;
    commit((state) => ({
      ...state,
      rows,
      nextCursor: initial.nextCursor,
      total,
      fullTotal: shown.q === '' ? total : state.fullTotal,
    }));
  }
  // Only a new `initial` starts this; the rest is read as it is then.
  useEffect(() => {
    latest.current.takeOver();
  }, [initial]);

  const remove = (keys: readonly string[]): Removal<T> => {
    const gone = new Set(keys);
    const items = current.current.rows.filter((row) => gone.has(keyOf(row)));
    const at = current.current.load;
    const started = generation.current;
    const wasPending = pendingRef.current;
    for (const key of keys) removedKeys.set(key, Infinity);
    commit((state) =>
      count(
        state,
        state.rows.filter((row) => !gone.has(keyOf(row))),
        -items.length,
      ),
    );

    return {
      items,
      confirm: (some = keys) => {
        // Every key, or one with no row left would refuse later renders for good.
        for (const key of some) removedKeys.set(key, generation.current);
        if (!alive.current) {
          for (const list of mounted.get(endpoint) ?? []) list.confirm(some);
          return;
        }
        // A search that ran meanwhile may have counted these songs. Loaded
        // further pages are worth more than that count.
        const stale = wasPending || generation.current !== started;
        if (stale && (pendingRef.current || !extended.current)) {
          latest.current.load(queryRef.current);
        }
      },
      restore: (some = items) => {
        for (const row of some) removedKeys.delete(keyOf(row));
        if (!alive.current) {
          const lists = mounted.get(endpoint);
          if (lists !== undefined && lists.size > 0) {
            for (const list of lists) list.restore(some);
            return;
          }
          // Nobody is looking: correct what Back will find.
          const left = leftLists.get(endpoint);
          if (left?.loaded === current.current && putBack(some)) {
            leftLists.set(endpoint, { ...left, loaded: current.current });
          } else {
            leftLists.delete(endpoint);
          }
          return;
        }
        // Positions mean nothing after another search, and a search still on
        // its way may not list the rows: ask the server.
        if (at === current.current.load && putBack(some)) return;
        commit((state) => count(state, state.rows, 0, some.length));
        latest.current.load(queryRef.current);
      },
      focus: (row) => {
        if (document.activeElement === document.body) setFocusRow({ key: keyOf(row) });
      },
    };
  };

  /** The whole list was deleted. */
  const clear = () => {
    controller.current?.abort();
    generation.current += 1;
    const next = { q: '', sort: queryRef.current.sort };
    queryRef.current = next;
    setQueryState(next);
    writeUrl(next, sorts);
    setPending(false);
    setFailure(null);
    setLoadingMore(false);
    const load = generation.current;
    commit(() => ({ rows: [], nextCursor: null, total: 0, fullTotal: 0, shown: next, load }));
  };

  const retry = () => {
    if (failureRef.current?.more === true) {
      setFailure(null);
      loadMore();
    } else {
      load(queryRef.current);
    }
  };

  return {
    ...loaded,
    sortOptions: sorts.options,
    query,
    pending,
    loadingMore,
    failure,
    announcement,
    focusRow,
    setQuery,
    loadMore: stableLoadMore,
    retry,
    remove,
    clear,
  };
}

export type SongPages<T, S extends string = SongSort> = ReturnType<typeof useSongPages<T, S>>;

/** Run a server action, turning a lost connection into an error outcome. */
export async function attempt<TOutcome>(
  action: () => Promise<TOutcome>,
): Promise<TOutcome | Failed> {
  try {
    return await action();
  } catch (error) {
    unstable_rethrow(error);
    const result = errorResult(error);
    return { status: 'error', message: result.status === 'error' ? result.message : '' };
  }
}

/** Remove rows at once, then offer to take it back for as long as the toast stays. */
export async function removeWithUndo<T>({
  remove,
  keys,
  keyOf,
  chunkSize,
  takeOut,
  restore,
  removedMessage,
  restoredMessage,
  duration,
  onUndoAgain,
}: {
  remove: (keys: readonly string[]) => Removal<T>;
  keys: readonly string[];
  keyOf: (row: T) => string;
  chunkSize: number;
  takeOut: (keys: string[]) => Promise<TakeOutOutcome>;
  restore: (undoToken: string) => Promise<ChangeOutcome>;
  removedMessage: (count: number) => string;
  restoredMessage: string;
  /** How long the message and its Undo stay. */
  duration?: number | undefined;
  /** Told the id of each further message with an Undo, after one that failed. */
  onUndoAgain?: ((toastId: string) => void) | undefined;
}): Promise<string | undefined> {
  const removal = remove(keys);
  const done: { items: readonly T[]; token: string | null }[] = [];

  for (let start = 0; start < keys.length; start += chunkSize) {
    const chunk = keys.slice(start, start + chunkSize);
    const outcome = await attempt(() => takeOut(chunk));
    if (outcome.status === 'error') {
      const gone = new Set(done.flatMap((part) => part.items));
      removal.restore(removal.items.filter((row) => !gone.has(row)));
      toast.error(outcome.message);
      break;
    }
    const items = removal.items.filter((row) => chunk.includes(keyOf(row)));
    removal.confirm(chunk);
    done.push({ items, token: outcome.undoToken });
  }
  if (done.length === 0) return;

  const undoable = done.filter(
    (part): part is { items: readonly T[]; token: string } => part.token !== null,
  );
  const undo = async (parts: typeof undoable, keyboard: boolean) => {
    const failed: typeof undoable = [];
    let message = '';
    for (const part of parts) {
      const outcome = await attempt(() => restore(part.token));
      if (outcome.status === 'error') {
        failed.push(part);
        message = outcome.message;
      } else {
        removal.restore(part.items);
      }
    }
    if (failed.length === 0) {
      toast.success(restoredMessage);
      const [first] = parts[0]?.items ?? [];
      if (keyboard && first !== undefined) removal.focus(first);
      return;
    }
    // Only a message that asks for another try gets a button for it: a full
    // list or an Undo that ran out would fail again.
    const again = /try again/iu.test(message);
    const id = toast.error(message, {
      takeFocus: keyboard,
      ...(again && { action: undoAction(failed) }),
    });
    if (again) onUndoAgain?.(id);
  };
  const undoAction = (parts: typeof undoable) => ({
    label: 'Undo',
    onClick: (keyboard: boolean) => void undo(parts, keyboard),
  });

  return toast.success(removedMessage(done.reduce((sum, part) => sum + part.items.length, 0)), {
    duration,
    ...(undoable.length > 0 && { action: undoAction(undoable) }),
  });
}
