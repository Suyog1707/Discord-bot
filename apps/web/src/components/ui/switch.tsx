'use client';

import {
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  type ComponentProps,
  type ReactNode,
} from 'react';

import { cn } from '@/lib/utils';

export interface SwitchProps extends Omit<
  ComponentProps<'input'>,
  'type' | 'role' | 'onChange' | 'checked' | 'defaultChecked'
> {
  checked?: boolean | undefined;
  defaultChecked?: boolean | undefined;
  onCheckedChange?: ((checked: boolean) => void) | undefined;
}

/** A real checkbox drawn as a switch, so it submits as one. */
export function Switch({ className, onCheckedChange, ref, checked, ...props }: SwitchProps) {
  const input = useRef<HTMLInputElement>(null);
  useImperativeHandle<HTMLInputElement | null, HTMLInputElement | null>(
    ref,
    () => input.current,
    [],
  );

  // A form reset (which follows every form action) restores the default, so
  // keep the default in step with a controlled state.
  useLayoutEffect(() => {
    if (input.current && checked !== undefined) input.current.defaultChecked = checked;
  }, [checked]);

  return (
    <input
      {...props}
      ref={input}
      checked={checked}
      type="checkbox"
      role="switch"
      onChange={(event) => onCheckedChange?.(event.target.checked)}
      className={cn(
        'bg-input checked:bg-brand before:bg-background relative h-6 w-11 shrink-0 cursor-pointer appearance-none rounded-full transition-colors before:absolute before:left-[3px] before:top-[3px] before:size-[18px] before:rounded-full before:transition-transform checked:before:translate-x-5 disabled:cursor-default disabled:opacity-50',
        // A 44px tall hit area around the 24px track.
        'after:absolute after:-inset-y-2.5 after:inset-x-0',
        className,
      )}
    />
  );
}

export interface SwitchFieldProps {
  name?: string | undefined;
  label: ReactNode;
  help?: ReactNode;
  defaultChecked?: boolean | undefined;
  checked?: boolean | undefined;
  onCheckedChange?: ((checked: boolean) => void) | undefined;
  disabled?: boolean | undefined;
}

/** A switch with its label and help text. */
export function SwitchField({ label, help, ...props }: SwitchFieldProps) {
  const id = useId();
  const helpId = `${id}-help`;
  const hasHelp = help !== undefined && help !== null && help !== '';

  return (
    <div className="flex items-start gap-3.5">
      <Switch
        {...props}
        id={id}
        className="mt-0.5"
        aria-describedby={hasHelp ? helpId : undefined}
      />
      <div>
        <label htmlFor={id} className="block cursor-pointer font-medium">
          {label}
        </label>
        {hasHelp && (
          <p id={helpId} className="text-muted-foreground max-w-[62ch] text-sm">
            {help}
          </p>
        )}
      </div>
    </div>
  );
}
