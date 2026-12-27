'use client';

import { Minus, Plus } from 'lucide-react';
import { useEffect, useLayoutEffect, useRef } from 'react';

import { cn } from '@/lib/utils';

export interface NumberFieldProps {
  id?: string | undefined;
  name?: string | undefined;
  value?: number | undefined;
  defaultValue?: number | undefined;
  onValueChange?: ((value: number) => void) | undefined;
  min?: number | undefined;
  max?: number | undefined;
  step?: number | undefined;
  suffix?: string | undefined;
  disabled?: boolean | undefined;
  required?: boolean | undefined;
  className?: string | undefined;
  'aria-label'?: string | undefined;
  'aria-describedby'?: string | undefined;
  'aria-invalid'?: boolean | undefined;
}

const STEP_BUTTON =
  'text-muted-foreground hover:bg-accent hover:text-foreground -my-px flex size-11 shrink-0 items-center justify-center rounded-lg focus-visible:-outline-offset-2 disabled:pointer-events-none';

function parse(text: string): number | null {
  const number = Number(text);
  return text.trim() === '' || !Number.isFinite(number) ? null : number;
}

const decimalsOf = (number: number) => String(number).split('.')[1]?.length ?? 0;

/**
 * A number input with minus and plus buttons. The input itself stays
 * uncontrolled so typing is never rewritten and a form reset works natively.
 *
 * The buttons go to the next whole step, counted from `min`, as the browser's
 * own stepper does: with a step of 1, "+" on 1.5 gives 2 and "-" gives 1.
 */
export function NumberField({
  value,
  defaultValue,
  onValueChange,
  min,
  max,
  step = 1,
  suffix,
  disabled,
  className,
  ...props
}: NumberFieldProps) {
  const input = useRef<HTMLInputElement>(null);
  const controlled = useRef(value);
  const fallback = value ?? defaultValue;

  useEffect(() => {
    controlled.current = value;
  }, [value]);

  // React leaves a focused number input's default stale, and a form reset
  // (which follows every form action) would bring the old number back.
  useLayoutEffect(() => {
    if (input.current && fallback !== undefined) input.current.defaultValue = String(fallback);
  }, [fallback]);

  useEffect(() => {
    const element = input.current;
    const form = element?.form;
    if (!element || !form) return;
    // The event fires before the values are reset.
    const reapply = () => {
      setTimeout(() => {
        if (controlled.current !== undefined) element.value = String(controlled.current);
      });
    };
    form.addEventListener('reset', reapply);
    return () => {
      form.removeEventListener('reset', reapply);
    };
  }, []);

  useEffect(() => {
    const element = input.current;
    if (element === null || value === undefined) return;
    if (parse(element.value) !== value) element.value = String(value);
  }, [value]);

  const clamp = (number: number) =>
    Math.min(max ?? Number.POSITIVE_INFINITY, Math.max(min ?? Number.NEGATIVE_INFINITY, number));

  const write = (number: number) => {
    if (input.current === null) return;
    input.current.value = String(number);
    onValueChange?.(number);
  };

  const nudge = (direction: 1 | -1) => {
    const current = parse(input.current?.value ?? '');
    if (current === null) {
      write(clamp(min ?? 0));
      return;
    }
    const base = min ?? 0;
    // Rounded so 0.3 counts as three steps of 0.1, not as 2.9999999999999996.
    const steps = Number(((current - base) / step).toFixed(6));
    const next = direction === 1 ? Math.floor(steps) + 1 : Math.ceil(steps) - 1;
    const decimals = Math.max(decimalsOf(step), decimalsOf(base));
    write(clamp(Number((base + next * step).toFixed(decimals))));
  };

  return (
    <div
      className={cn(
        'border-control hover:border-control-strong focus-within:border-control-strong has-[[aria-invalid=true]]:border-destructive bg-card inline-flex h-11 items-center rounded-lg border transition-colors',
        disabled === true && 'opacity-50',
        className,
      )}
    >
      <button
        type="button"
        aria-label="Decrease"
        disabled={disabled}
        onClick={() => {
          nudge(-1);
        }}
        className={STEP_BUTTON}
      >
        <Minus aria-hidden className="size-4" />
      </button>
      <input
        {...props}
        ref={input}
        type="number"
        inputMode={step % 1 === 0 && (min ?? -1) >= 0 ? 'numeric' : 'decimal'}
        defaultValue={value ?? defaultValue}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onChange={(event) => {
          const number = parse(event.target.value);
          // Out of range may only be half typed; blur clamps it.
          if (number !== null && number === clamp(number)) onValueChange?.(number);
        }}
        onBlur={(event) => {
          const number = parse(event.target.value);
          if (number !== null && number !== clamp(number)) write(clamp(number));
        }}
        // 44px like the buttons: h-full would lose the border's 2px.
        className="md:pointer-fine:text-sm -my-px h-11 w-16 min-w-0 flex-1 appearance-none bg-transparent text-center text-base tabular-nums [-moz-appearance:textfield] focus-visible:-outline-offset-2 [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
      />
      {suffix !== undefined && <span className="text-muted-foreground pr-1 text-sm">{suffix}</span>}
      <button
        type="button"
        aria-label="Increase"
        disabled={disabled}
        onClick={() => {
          nudge(1);
        }}
        className={STEP_BUTTON}
      >
        <Plus aria-hidden className="size-4" />
      </button>
    </div>
  );
}
