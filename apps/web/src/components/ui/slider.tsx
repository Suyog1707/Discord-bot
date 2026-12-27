'use client';

import { useEffect, useRef, useState, type CSSProperties } from 'react';

import { cn } from '@/lib/utils';

export interface SliderProps {
  id?: string | undefined;
  name?: string | undefined;
  value?: number | undefined;
  defaultValue?: number | undefined;
  onValueChange?: ((value: number) => void) | undefined;
  /** Fires once when a drag, key press or blur leaves a new value behind. */
  onValueCommit?: ((value: number) => void) | undefined;
  min?: number | undefined;
  max?: number | undefined;
  step?: number | undefined;
  suffix?: string | undefined;
  showValue?: boolean | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
  'aria-label'?: string | undefined;
  'aria-labelledby'?: string | undefined;
  'aria-describedby'?: string | undefined;
}

export function Slider({
  value,
  defaultValue,
  onValueChange,
  onValueCommit,
  min = 0,
  max = 100,
  step = 1,
  suffix = '',
  showValue = true,
  className,
  ...props
}: SliderProps) {
  const [inner, setInner] = useState(defaultValue ?? min);
  const current = value ?? inner;
  const committed = useRef(current);
  /** True between the first change and the commit that follows it. */
  const dirty = useRef(false);

  useEffect(() => {
    if (!dirty.current) committed.current = current;
  }, [current]);

  const commit = (next: number) => {
    if (!dirty.current) return;
    dirty.current = false;
    if (next === committed.current) return;
    committed.current = next;
    onValueCommit?.(next);
  };

  const fill = max > min ? Math.min(100, Math.max(0, ((current - min) / (max - min)) * 100)) : 0;

  return (
    <div className={cn('flex items-center gap-3', className)}>
      <input
        {...props}
        type="range"
        min={min}
        max={max}
        step={step}
        value={current}
        aria-valuetext={`${String(current)}${suffix}`}
        onChange={(event) => {
          const next = Number(event.target.value);
          dirty.current = true;
          setInner(next);
          onValueChange?.(next);
        }}
        onPointerUp={(event) => {
          commit(Number(event.currentTarget.value));
        }}
        onPointerCancel={(event) => {
          commit(Number(event.currentTarget.value));
        }}
        onKeyUp={(event) => {
          commit(Number(event.currentTarget.value));
        }}
        onBlur={(event) => {
          commit(Number(event.currentTarget.value));
        }}
        className="slider-track min-w-0 flex-1"
        style={{ '--fill': `${String(fill)}%` } as CSSProperties}
      />
      {showValue && (
        <span aria-hidden className="min-w-[5ch] text-right text-sm tabular-nums">
          {current}
          {suffix}
        </span>
      )}
    </div>
  );
}
