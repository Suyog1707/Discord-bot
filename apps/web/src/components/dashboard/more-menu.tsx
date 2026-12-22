'use client';

import { Ellipsis, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useFormStatus } from 'react-dom';

import { Button } from '@/components/ui/button';

/** Secondary actions behind one button. Closes on Escape or a click elsewhere. */
export function MoreMenu({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const wrapperRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return undefined;
    const onPointerDown = (event: PointerEvent) => {
      if (wrapperRef.current?.contains(event.target as Node) === false) setOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      setOpen(false);
      triggerRef.current?.focus();
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [open]);

  return (
    <div ref={wrapperRef} className="relative shrink-0">
      <Button
        ref={triggerRef}
        type="button"
        size="icon"
        variant="ghost"
        aria-label={label}
        aria-expanded={open}
        onClick={() => {
          setOpen((value) => !value);
        }}
      >
        <Ellipsis aria-hidden />
      </Button>
      {open && (
        <div className="bg-popover text-popover-foreground absolute bottom-full right-0 z-10 mb-1 flex w-48 flex-col rounded-xl p-1.5 shadow-lg shadow-black/20 ring-1 ring-black/5 [&_a]:w-full [&_a]:justify-start [&_button]:w-full [&_button]:justify-start">
          {children}
        </div>
      )}
    </div>
  );
}

/** Deleting cannot be undone, so the first press only asks. */
export function ConfirmDeleteButton() {
  const { pending } = useFormStatus();
  const [armed, setArmed] = useState(false);
  return (
    <Button
      type={armed ? 'submit' : 'button'}
      size="sm"
      variant="destructive"
      disabled={pending}
      onClick={(event) => {
        if (armed) return;
        // React may turn this same button into a submit before the click ends.
        event.preventDefault();
        setArmed(true);
      }}
    >
      <Trash2 aria-hidden />
      {pending ? 'Deleting…' : armed ? 'Yes, delete it' : 'Delete'}
    </Button>
  );
}
