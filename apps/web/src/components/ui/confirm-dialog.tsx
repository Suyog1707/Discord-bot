'use client';

import { Loader2 } from 'lucide-react';
import { unstable_rethrow } from 'next/navigation';
import {
  useEffect,
  useRef,
  useState,
  useTransition,
  type ReactElement,
  type ReactNode,
} from 'react';

import { errorResult, IDLE_RESULT, type ActionResult } from '@/lib/action-result';

import { Button } from './button';
import { Dialog, DialogContent, DialogFooter, DialogTrigger } from './dialog';

export interface ConfirmDialogProps {
  title: ReactNode;
  description?: ReactNode | undefined;
  confirmLabel: string;
  cancelLabel?: string | undefined;
  tone?: 'destructive' | 'default' | undefined;
  // A plain server action returns nothing, so `void` belongs in the union.
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type
  onConfirm: () => void | ActionResult | Promise<void | ActionResult>;
  /** Element that opens the dialog; leave out when controlling `open`. */
  trigger?: ReactElement | undefined;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
}

export function ConfirmDialog({
  title,
  description,
  confirmLabel,
  cancelLabel = 'Cancel',
  tone = 'destructive',
  onConfirm,
  trigger,
  open: openProp,
  onOpenChange,
}: ConfirmDialogProps) {
  const [inner, setInner] = useState(false);
  const open = openProp ?? inner;
  const [result, setResult] = useState<ActionResult>(IDLE_RESULT);
  // A transition, so a redirect thrown by the action reaches Next's error boundary.
  const [pending, startTransition] = useTransition();
  const running = useRef(false);
  // Set on success until the next opening: the dialog is still clickable while it closes.
  const done = useRef(false);
  useEffect(() => {
    if (open) done.current = false;
  }, [open]);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const confirmRef = useRef<HTMLButtonElement>(null);

  const setOpen = (next: boolean) => {
    if (!next) setResult(IDLE_RESULT);
    setInner(next);
    onOpenChange?.(next);
  };

  const confirm = () => {
    if (running.current || done.current || !open) return;
    running.current = true;
    setResult(IDLE_RESULT);
    startTransition(async () => {
      try {
        const outcome = (await onConfirm()) as ActionResult | undefined;
        if (outcome?.status === 'error') {
          setResult(outcome);
          confirmRef.current?.focus();
        } else {
          done.current = true;
          setOpen(false);
        }
      } catch (error) {
        try {
          unstable_rethrow(error);
        } catch (routerError) {
          done.current = true;
          setOpen(false);
          throw routerError;
        }
        setResult(errorResult(error));
        confirmRef.current?.focus();
      } finally {
        running.current = false;
      }
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!running.current) setOpen(next);
      }}
    >
      {trigger && <DialogTrigger asChild>{trigger}</DialogTrigger>}
      <DialogContent
        role="alertdialog"
        title={title}
        description={description}
        showClose={false}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          cancelRef.current?.focus();
        }}
        onInteractOutside={(event) => {
          event.preventDefault();
        }}
      >
        {result.status === 'error' && (
          <p role="alert" className="text-destructive mt-3 text-sm">
            {result.message}
          </p>
        )}
        {/* Not `disabled` while running: focus would have nowhere to stay in the dialog. */}
        <DialogFooter>
          <Button
            ref={cancelRef}
            variant="outline"
            className="aria-disabled:opacity-50"
            aria-disabled={pending || undefined}
            onClick={() => {
              if (!running.current) setOpen(false);
            }}
          >
            {cancelLabel}
          </Button>
          <Button
            ref={confirmRef}
            variant={tone === 'destructive' ? 'destructive-solid' : 'default'}
            className="aria-disabled:opacity-50"
            aria-disabled={pending || undefined}
            aria-busy={pending || undefined}
            onClick={confirm}
          >
            {pending && <Loader2 aria-hidden className="animate-spin" />}
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
