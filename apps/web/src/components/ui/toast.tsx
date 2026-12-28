'use client';

/**
 * Short messages at the bottom of the screen.
 *
 * A module-level store, like lib/theme.ts, so any handler can call `toast()`
 * without a provider. `<Toaster />` is mounted once.
 */
import { CircleAlert, CircleCheck, Info, X } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';

import { Button } from '@/components/ui/button';
import type { ActionResult } from '@/lib/action-result';

export type ToastTone = 'success' | 'error' | 'info';

export interface ToastOptions {
  tone?: ToastTone | undefined;
  /** `keyboard`: pressed with Enter or Space, so focus needs a new place. */
  action?: { label: string; onClick: (keyboard: boolean) => void } | undefined;
  /** Move focus to the action, when the button that led here has gone. */
  takeFocus?: boolean | undefined;
  /** Milliseconds on screen, not counting paused time. */
  duration?: number | undefined;
}

interface ToastItem {
  id: string;
  message: string;
  tone: ToastTone;
  action: ToastOptions['action'];
  duration: number;
  takeFocus: boolean;
}

const MAX_TOASTS = 3;
const NONE: readonly ToastItem[] = [];

let items = NONE;
let nextId = 0;
const listeners = new Set<() => void>();

function setItems(next: readonly ToastItem[]): void {
  items = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function push(message: string, options: ToastOptions = {}): string {
  const tone = options.tone ?? 'info';
  const fallback = tone === 'error' ? 10_000 : options.action ? 8_000 : 5_000;
  const id = `toast-${String(++nextId)}`;
  const item = {
    id,
    message,
    tone,
    action: options.action,
    duration: options.duration ?? fallback,
    takeFocus: options.takeFocus ?? false,
  };
  setItems([...items, item].slice(-MAX_TOASTS));
  return id;
}

/** Removes one message, or all of them without an id. */
function dismiss(id?: string): void {
  setItems(id === undefined ? NONE : items.filter((item) => item.id !== id));
}

export const toast = Object.assign(push, {
  success: (message: string, options?: ToastOptions) =>
    push(message, { ...options, tone: 'success' }),
  error: (message: string, options?: ToastOptions) => push(message, { ...options, tone: 'error' }),
  dismiss,
});

const announced = new WeakSet<ActionResult>();

/** Toasts the outcome of a `useActionState` action, once per result object. */
export function useActionToast(result: ActionResult): void {
  useEffect(() => {
    if (result.status === 'idle' || announced.has(result)) return;
    announced.add(result);
    toast[result.status](result.message);
  }, [result]);
}

function subscribeVisibility(listener: () => void): () => void {
  document.addEventListener('visibilitychange', listener);
  return () => {
    document.removeEventListener('visibilitychange', listener);
  };
}

const ICONS = {
  success: <CircleCheck aria-hidden className="text-brand size-5 shrink-0" />,
  error: <CircleAlert aria-hidden className="text-destructive size-5 shrink-0" />,
  info: <Info aria-hidden className="text-muted-foreground size-5 shrink-0" />,
};

function ToastCard({ item, paused }: { item: ToastItem; paused: boolean }) {
  const { id, message, tone, action, duration, takeFocus } = item;
  const remaining = useRef(duration);
  const card = useRef<HTMLLIElement>(null);

  useEffect(() => {
    if (takeFocus) card.current?.querySelector('button')?.focus();
  }, [takeFocus]);

  useEffect(() => {
    // setTimeout treats Infinity as 0; such a message stays until dismissed.
    if (paused || !Number.isFinite(remaining.current)) return;
    let started = 0;
    let timer: ReturnType<typeof setTimeout>;
    const spend = () => {
      const { current } = card;
      // Behind a newer message over an open sheet (globals.css): it gets its
      // full time once it can be read.
      if (current !== null && getComputedStyle(current).display === 'none') {
        remaining.current = duration;
      } else {
        remaining.current = Math.max(remaining.current - (Date.now() - started), 0);
      }
    };
    const run = () => {
      started = Date.now();
      timer = setTimeout(
        () => {
          spend();
          if (remaining.current > 0) run();
          else dismiss(id);
        },
        Math.min(remaining.current, 250),
      );
    };
    run();
    return () => {
      clearTimeout(timer);
      spend();
    };
  }, [id, paused, duration]);

  return (
    <li
      ref={card}
      className="bg-popover text-popover-foreground ring-border pointer-events-auto flex items-center gap-3 rounded-xl py-2 pl-4 pr-2 shadow-lg shadow-black/20 ring-1"
    >
      {ICONS[tone]}
      <p className="min-w-0 flex-1 break-words text-sm font-medium">{message}</p>
      <div className="ml-auto flex shrink-0 items-center gap-3">
        {action && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="pointer-coarse:h-11"
            onClick={(event) => {
              // No pointer behind the click.
              action.onClick(event.detail === 0);
              dismiss(id);
            }}
          >
            {action.label}
          </Button>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Dismiss"
          className="md:pointer-fine:size-9 size-11"
          onClick={() => {
            dismiss(id);
          }}
        >
          <X aria-hidden />
        </Button>
      </div>
    </li>
  );
}

export function Toaster() {
  const toasts = useSyncExternalStore(
    subscribe,
    () => items,
    () => NONE,
  );
  const hidden = useSyncExternalStore(
    subscribeVisibility,
    () => document.hidden,
    () => false,
  );
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const stack = useRef<HTMLOListElement>(null);

  // Removing the hovered or focused card does not always fire leave or blur.
  useEffect(() => {
    if (toasts.length === 0) setHovered(false);
    if (!stack.current?.contains(document.activeElement)) setFocused(false);
  }, [toasts]);

  const paused = hovered || focused || hidden;

  return (
    <>
      {/* Mounted before any message, or screen readers would miss the first one. */}
      <div role="status" aria-live="polite" aria-atomic="false" className="sr-only">
        {toasts.map((item) => item.tone !== 'error' && <p key={item.id}>{item.message}</p>)}
      </div>
      <div role="alert" aria-live="assertive" aria-atomic="false" className="sr-only">
        {toasts.map((item) => item.tone === 'error' && <p key={item.id}>{item.message}</p>)}
      </div>
      <ol
        ref={stack}
        aria-label="Notifications"
        // Announces nothing itself. Radix hides everything outside an open panel from
        // screen readers except live regions, and Undo has to stay in reach.
        aria-live="off"
        data-toaster
        className="z-60 pointer-events-none fixed inset-x-4 bottom-[calc(var(--bars,0px)+1rem)] mx-auto flex max-w-sm flex-col gap-2 md:left-auto md:right-4 md:mx-0 md:w-96"
        onPointerEnter={() => {
          setHovered(true);
        }}
        onPointerLeave={() => {
          setHovered(false);
        }}
        onFocus={() => {
          setFocused(true);
        }}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false);
        }}
      >
        {toasts.map((item) => (
          <ToastCard key={item.id} item={item} paused={paused} />
        ))}
      </ol>
    </>
  );
}
