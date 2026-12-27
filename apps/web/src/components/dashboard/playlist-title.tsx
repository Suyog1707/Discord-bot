'use client';

/** A playlist's name, renamed where it stands. */
import { Pencil } from 'lucide-react';
import { useEffect, useId, useRef, useState, useTransition } from 'react';

import { attempt } from './use-song-pages';

import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { toast } from '@/components/ui/toast';
import type { ActionResult } from '@/lib/action-result';

export function PlaylistTitle({
  name,
  rename,
}: {
  name: string;
  rename: (name: string) => Promise<ActionResult>;
}) {
  const [shown, setShown] = useState(name);
  const [seen, setSeen] = useState(name);
  if (seen !== name) {
    setSeen(name);
    setShown(name);
  }
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(name);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();
  const running = useRef(false);
  const input = useRef<HTMLInputElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const wasEditing = useRef(false);
  const id = useId();
  const errorId = `${id}-error`;

  // Into the input with the name selected, and back to the button afterwards.
  useEffect(() => {
    if (editing) {
      input.current?.focus();
      input.current?.select();
    } else if (wasEditing.current) {
      editButton.current?.focus();
    }
    wasEditing.current = editing;
  }, [editing]);

  const close = () => {
    setError(null);
    setEditing(false);
  };

  const save = () => {
    if (running.current) return;
    const next = text.trim();
    if (next === shown) {
      close();
      return;
    }
    if (next === '') {
      setError('Enter a name for the playlist.');
      input.current?.focus();
      return;
    }
    running.current = true;
    setError(null);
    startTransition(async () => {
      try {
        const result: ActionResult = await attempt(() => rename(next));
        if (result.status === 'error') {
          setError(result.message);
          input.current?.focus();
          return;
        }
        setShown(next);
        setEditing(false);
        if (result.status === 'success') toast.success(result.message);
      } finally {
        running.current = false;
      }
    });
  };

  return (
    <div className="flex w-full min-w-0 items-start gap-1">
      {/* Kept while editing, so the page never loses its heading. */}
      <h1
        className={
          editing
            ? 'sr-only'
            : 'line-clamp-3 min-w-0 break-words text-2xl font-semibold leading-tight tracking-tight md:text-5xl'
        }
      >
        {shown}
      </h1>
      {editing ? (
        <form
          noValidate
          className="flex w-full min-w-0 max-w-lg flex-col gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            save();
          }}
          onKeyDown={(event) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (!running.current) close();
          }}
        >
          <label htmlFor={id} className="sr-only">
            Playlist name
          </label>
          <Input
            ref={input}
            id={id}
            value={text}
            required
            maxLength={100}
            readOnly={pending}
            aria-invalid={error !== null || undefined}
            aria-describedby={error === null ? undefined : errorId}
            onChange={(event) => {
              setText(event.target.value);
            }}
          />
          {error !== null && (
            <p id={errorId} role="alert" className="text-destructive break-words text-sm">
              {error}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            {/* Not `disabled` while saving, or keyboard focus would be lost. */}
            <Button
              type="submit"
              size="sm"
              className="aria-disabled:opacity-50"
              aria-disabled={pending || undefined}
              aria-busy={pending || undefined}
            >
              {pending ? 'Saving…' : 'Save'}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="aria-disabled:opacity-50"
              aria-disabled={pending || undefined}
              onClick={() => {
                if (!running.current) close();
              }}
            >
              Cancel
            </Button>
          </div>
        </form>
      ) : (
        <Button
          ref={editButton}
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Edit name"
          onClick={() => {
            setText(shown);
            setEditing(true);
          }}
        >
          <Pencil aria-hidden />
        </Button>
      )}
    </div>
  );
}
