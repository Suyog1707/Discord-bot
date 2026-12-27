'use client';

import { Search, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { cn } from '@/lib/utils';

import { Input } from './input';

export interface SearchInputProps {
  /** The query currently applied to the results. */
  value: string;
  onSearch: (query: string) => void;
  label: string;
  placeholder?: string | undefined;
  delay?: number | undefined;
  className?: string | undefined;
  id?: string | undefined;
}

export function SearchInput({
  value,
  onSearch,
  label,
  placeholder,
  delay = 250,
  className,
  id,
}: SearchInputProps) {
  const [text, setText] = useState(value);
  const input = useRef<HTMLInputElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  /** Queries sent and not yet seen coming back as `value`. */
  const sent = useRef<string[]>([]);
  const search = useRef(onSearch);
  /** `value` for the debounce timer, whose closure may be a render behind. */
  const applied = useRef(value);

  useEffect(() => {
    search.current = onSearch;
  }, [onSearch]);

  useEffect(() => {
    applied.current = value;
    // Trimmed, because a parent may trim the query before handing it back.
    const exact = sent.current.lastIndexOf(value);
    const echo =
      exact >= 0 ? exact : sent.current.map((query) => query.trim()).lastIndexOf(value.trim());
    if (echo >= 0) {
      // Our own search coming back: the box may already hold newer typing.
      sent.current.splice(0, echo + 1);
      return;
    }
    clearTimeout(timer.current);
    sent.current = [];
    setText(value);
  }, [value]);

  useEffect(
    () => () => {
      clearTimeout(timer.current);
    },
    [],
  );

  // Radix closes dialogs from a capture listener on the document, ahead of the
  // input's own handler; only a window listener runs early enough to stop it.
  useEffect(() => {
    const keepOpen = (event: KeyboardEvent) => {
      const element = input.current;
      if (event.key === 'Escape' && event.target === element && element?.value) {
        event.preventDefault();
      }
    };
    window.addEventListener('keydown', keepOpen, true);
    return () => {
      window.removeEventListener('keydown', keepOpen, true);
    };
  }, []);

  const send = (query: string) => {
    clearTimeout(timer.current);
    if (query !== applied.current || sent.current.length > 0) sent.current.push(query);
    search.current(query);
  };

  const clear = () => {
    setText('');
    send('');
    input.current?.focus();
  };

  return (
    <div className={cn('relative', className)}>
      <Search
        aria-hidden
        className="text-muted-foreground pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2"
      />
      <Input
        ref={input}
        id={id}
        type="search"
        aria-label={label}
        placeholder={placeholder}
        value={text}
        className="pl-9 pr-11"
        onChange={(event) => {
          const next = event.target.value;
          setText(next);
          clearTimeout(timer.current);
          timer.current = setTimeout(() => {
            send(next);
          }, delay);
        }}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            send(text);
          } else if (event.key === 'Escape' && text !== '') {
            event.preventDefault();
            clear();
          }
        }}
      />
      {text !== '' && (
        <button
          type="button"
          aria-label="Clear search"
          onClick={clear}
          className="text-muted-foreground hover:text-foreground md:pointer-fine:size-9 md:pointer-fine:right-1 absolute right-0 top-1/2 flex size-11 -translate-y-1/2 items-center justify-center rounded-lg"
        >
          <X aria-hidden className="size-4" />
        </button>
      )}
    </div>
  );
}
