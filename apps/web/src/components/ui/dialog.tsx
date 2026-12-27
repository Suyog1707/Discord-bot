'use client';

import * as DialogPrimitive from '@radix-ui/react-dialog';
import { X } from 'lucide-react';
import { createContext, useContext, useState, type ComponentProps, type ReactNode } from 'react';

import { cn } from '@/lib/utils';

import { Button } from './button';

const OpenerContext = createContext<HTMLElement | null>(null);

/**
 * What to give focus back to when a dialog is opened by state rather than by a
 * `DialogTrigger`. A menu item is gone once its menu closes, so use the menu's button.
 */
function findOpener(): HTMLElement | null {
  if (typeof document === 'undefined') return null;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || active === document.body) return null;
  const menu = active.closest('[role="menu"]');
  if (!menu) return active;
  return document.getElementById(menu.getAttribute('aria-labelledby') ?? '');
}

function Dialog({ open, ...props }: ComponentProps<typeof DialogPrimitive.Root>) {
  // Read during render: by the time effects run, the menu item is already gone.
  const [seen, setSeen] = useState(() => ({
    open: open === true,
    opener: open === true ? findOpener() : null,
  }));
  if (open !== undefined && open !== seen.open) {
    setSeen({ open, opener: open ? findOpener() : seen.opener });
  }

  return (
    <OpenerContext.Provider value={seen.opener}>
      <DialogPrimitive.Root {...props} {...(open !== undefined && { open })} />
    </OpenerContext.Provider>
  );
}

const DialogTrigger = DialogPrimitive.Trigger;
const DialogClose = DialogPrimitive.Close;

export type DialogContentProps = Omit<ComponentProps<typeof DialogPrimitive.Content>, 'title'> & {
  title: ReactNode;
  description?: ReactNode | undefined;
  /** The close X in the corner. */
  showClose?: boolean | undefined;
};

function DialogContent({
  title,
  description,
  showClose = true,
  children,
  className,
  onCloseAutoFocus,
  onInteractOutside,
  ...props
}: DialogContentProps) {
  const opener = useContext(OpenerContext);
  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="bg-scrim data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 fixed inset-0 z-50" />
      <DialogPrimitive.Content
        {...(!description && { 'aria-describedby': undefined })}
        {...props}
        onInteractOutside={(event) => {
          onInteractOutside?.(event);
          // Toasts sit outside the dialog; using one must not dismiss it. Radix can ask
          // after the click, when the pressed toast has already left the page.
          const { target } = event.detail.originalEvent;
          if (
            target instanceof Element &&
            (!target.isConnected || target.closest('[data-toaster]'))
          ) {
            event.preventDefault();
          }
        }}
        onCloseAutoFocus={(event) => {
          onCloseAutoFocus?.(event);
          if (!event.defaultPrevented && opener?.isConnected) {
            event.preventDefault();
            opener.focus();
          }
        }}
        className={cn(
          'bg-popover text-popover-foreground ring-border fixed inset-x-0 bottom-0 z-50 flex max-h-[85dvh] flex-col rounded-t-xl p-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] shadow-lg shadow-black/20 ring-1',
          'sm:inset-x-auto sm:bottom-auto sm:left-1/2 sm:top-1/2 sm:w-[calc(100%-2rem)] sm:max-w-md sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl sm:pb-6',
          'data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=closed]:animate-out data-[state=closed]:fade-out-0',
          className,
        )}
      >
        <div className={cn('flex shrink-0 flex-col gap-2', showClose && 'pr-10')}>
          <DialogPrimitive.Title className="text-lg font-semibold">{title}</DialogPrimitive.Title>
          {description ? (
            <DialogPrimitive.Description className="text-muted-foreground text-sm">
              {description}
            </DialogPrimitive.Description>
          ) : null}
        </div>
        {/* The padding keeps focus outlines from being clipped by the scroller. */}
        <div className="-mx-1 min-h-0 overflow-y-auto px-1 py-1">{children}</div>
        {showClose && (
          <DialogPrimitive.Close asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Close"
              className="absolute right-3 top-3"
            >
              <X aria-hidden />
            </Button>
          </DialogPrimitive.Close>
        )}
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  );
}

function DialogFooter({ className, ...props }: ComponentProps<'div'>) {
  return (
    <div
      className={cn('mt-4 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end', className)}
      {...props}
    />
  );
}

export { Dialog, DialogClose, DialogContent, DialogFooter, DialogTrigger };
