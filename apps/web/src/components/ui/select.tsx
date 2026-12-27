'use client';

import * as SelectPrimitive from '@radix-ui/react-select';
import { Check, ChevronDown } from 'lucide-react';
import { useId, useState } from 'react';

import { cn } from '@/lib/utils';

import { controlStyles } from './input';
import { menuItemStyles, panelStyles, sheetStyles } from './panel';

export interface SelectOption {
  value: string;
  label: string;
  disabled?: boolean | undefined;
}

export interface SelectProps {
  options: readonly SelectOption[];
  value?: string | undefined;
  defaultValue?: string | undefined;
  onValueChange?: ((value: string) => void) | undefined;
  name?: string | undefined;
  id?: string | undefined;
  placeholder?: string | undefined;
  size?: 'default' | 'sm' | undefined;
  align?: 'start' | 'center' | 'end' | undefined;
  disabled?: boolean | undefined;
  className?: string | undefined;
  'aria-label'?: string | undefined;
  'aria-labelledby'?: string | undefined;
  'aria-describedby'?: string | undefined;
  'aria-invalid'?: boolean | 'true' | 'false' | undefined;
}

/** Radix forbids an item value of '', which stands for "none" in our forms. */
const EMPTY = '__empty__';

export function Select({
  options,
  value,
  defaultValue,
  onValueChange,
  name,
  id,
  placeholder = 'Choose an option',
  size = 'default',
  align = 'start',
  disabled,
  className,
  ...aria
}: SelectProps) {
  const [inner, setInner] = useState(defaultValue);
  const current = value ?? inner;
  const detachedFormId = useId();

  const chosen = options.find((option) => option.value === current);
  const known = chosen !== undefined;
  const internal = known ? chosen.value || EMPTY : '';
  // A value whose option is gone (a deleted role) is still set, and still submitted.
  const missing = !known && current !== undefined && current !== '';

  const handleChange = (next: string) => {
    // Radix's hidden native select can report '' while its options change.
    if (next === '') return;
    const real = next === EMPTY ? '' : next;
    setInner(real);
    onValueChange?.(real);
  };

  return (
    <>
      {/*
        `form` names a form that does not exist on purpose: otherwise Radix puts
        the first value back when React resets the form after a server action.
      */}
      <SelectPrimitive.Root
        value={internal}
        onValueChange={handleChange}
        form={detachedFormId}
        {...(disabled !== undefined && { disabled })}
      >
        <SelectPrimitive.Trigger
          {...aria}
          id={id}
          className={cn(
            controlStyles,
            'data-placeholder:text-muted-foreground flex items-center justify-between gap-2 text-left',
            size === 'sm' && 'md:pointer-fine:h-9',
            className,
          )}
        >
          <span className="min-w-0 truncate">
            {/* The label itself, or Radix fills it in only once JavaScript runs. */}
            <SelectPrimitive.Value placeholder={missing ? 'Unavailable' : placeholder}>
              {chosen?.label}
            </SelectPrimitive.Value>
          </span>
          <SelectPrimitive.Icon asChild>
            <ChevronDown aria-hidden className="text-muted-foreground size-4 shrink-0" />
          </SelectPrimitive.Icon>
        </SelectPrimitive.Trigger>
        <SelectPrimitive.Portal>
          <SelectPrimitive.Content
            data-sheet=""
            position="popper"
            align={align}
            sideOffset={6}
            className={cn(
              panelStyles,
              'max-h-(--radix-select-content-available-height) max-w-(--radix-select-content-available-width) min-w-(--radix-select-trigger-width) flex flex-col overflow-hidden',
              sheetStyles,
            )}
          >
            <SelectPrimitive.Viewport>
              {options.map((option) => (
                <SelectPrimitive.Item
                  key={option.value}
                  value={option.value || EMPTY}
                  {...(option.disabled !== undefined && { disabled: option.disabled })}
                  className={cn(menuItemStyles, '[&_svg]:text-brand relative pr-9')}
                >
                  <span className="min-w-0 truncate">
                    <SelectPrimitive.ItemText>{option.label}</SelectPrimitive.ItemText>
                  </span>
                  <SelectPrimitive.ItemIndicator className="absolute right-3 flex">
                    <Check aria-hidden />
                  </SelectPrimitive.ItemIndicator>
                </SelectPrimitive.Item>
              ))}
            </SelectPrimitive.Viewport>
          </SelectPrimitive.Content>
        </SelectPrimitive.Portal>
      </SelectPrimitive.Root>
      {name !== undefined && (
        <input type="hidden" name={name} value={current ?? ''} disabled={disabled} />
      )}
    </>
  );
}
