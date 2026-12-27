'use client';

import { Upload } from 'lucide-react';
import { useEffect, useRef, useState, type DragEvent } from 'react';

import { cn } from '@/lib/utils';

import { Button, buttonVariants } from './button';

export interface FileUploadProps {
  id: string;
  name: string;
  accept?: string | undefined;
  maxBytes?: number | undefined;
  required?: boolean | undefined;
  hint?: string | undefined;
  onFileChange?: ((file: File | null) => void) | undefined;
  className?: string | undefined;
  'aria-describedby'?: string | undefined;
}

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  const kilobytes = bytes / 1024;
  if (kilobytes < 1024) return `${String(Math.round(kilobytes))} KB`;
  return `${String(Math.round((kilobytes / 1024) * 10) / 10)} MB`;
}

/** The `accept` attribute only filters the picker, so drops are checked with this. */
function accepts(file: File, accept: string): boolean {
  const name = file.name.toLowerCase();
  const type = file.type.toLowerCase();
  return accept
    .split(',')
    .map((rule) => rule.trim().toLowerCase())
    .filter((rule) => rule !== '')
    .some((rule) => {
      if (rule === '*/*') return true;
      // Some systems give .json files no type at all.
      if (rule === 'application/json' && type === '') return name.endsWith('.json');
      if (rule.startsWith('.')) return name.endsWith(rule);
      if (rule.endsWith('/*')) return type.startsWith(rule.slice(0, -1));
      return type === rule;
    });
}

function onlyFile(files: FileList, file: File): FileList {
  if (files.length === 1) return files;
  const transfer = new DataTransfer();
  transfer.items.add(file);
  return transfer.files;
}

export function FileUpload({
  id,
  name,
  accept,
  maxBytes,
  required,
  hint,
  onFileChange,
  className,
  'aria-describedby': describedBy,
}: FileUploadProps) {
  const input = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const changed = useRef(onFileChange);
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;

  useEffect(() => {
    changed.current = onFileChange;
  }, [onFileChange]);

  // React resets a form after its server action; follow it.
  useEffect(() => {
    const form = input.current?.form;
    if (!form) return;
    const reset = () => {
      setFile(null);
      setError(null);
      changed.current?.(null);
    };
    form.addEventListener('reset', reset);
    return () => {
      form.removeEventListener('reset', reset);
    };
  }, []);

  const sizeProblem = (candidate: File): string | null => {
    if (maxBytes !== undefined && candidate.size > maxBytes) {
      return `The file is larger than ${formatSize(maxBytes)}.`;
    }
    return null;
  };

  const choose = (next: File | null) => {
    setFile(next);
    changed.current?.(next);
  };

  const clear = () => {
    if (input.current) input.current.value = '';
    choose(null);
  };

  const drop = (event: DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const files = event.dataTransfer.files;
    const next = files[0];
    if (!next || !input.current) return;
    const problem =
      accept !== undefined && accept !== '' && !accepts(next, accept)
        ? 'That file type is not accepted.'
        : sizeProblem(next);
    setError(problem);
    // A rejected drop is never assigned, so an earlier choice stays.
    if (problem !== null) return;
    input.current.files = onlyFile(files, next);
    choose(next);
  };

  const described = [describedBy, hint === undefined ? undefined : hintId, error && errorId]
    .filter(Boolean)
    .join(' ');

  return (
    <div className={cn('flex flex-col gap-2', className)}>
      <div
        onDragOver={(event) => {
          event.preventDefault();
          setDragging(true);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={drop}
        className={cn(
          'border-control-strong has-[input:focus-visible]:outline-ring relative rounded-xl border border-dashed transition-colors has-[input:focus-visible]:outline-2 has-[input:focus-visible]:outline-offset-2',
          dragging ? 'bg-brand-soft border-brand' : 'bg-card',
        )}
      >
        <input
          ref={input}
          id={id}
          name={name}
          type="file"
          accept={accept}
          required={required}
          aria-describedby={described === '' ? undefined : described}
          aria-invalid={error === null ? undefined : true}
          className="sr-only"
          onChange={(event) => {
            const next = event.target.files?.[0] ?? null;
            const problem = next === null ? null : sizeProblem(next);
            setError(problem);
            if (problem === null) choose(next);
            else clear();
          }}
        />
        {file === null ? (
          <label
            htmlFor={id}
            className="flex cursor-pointer flex-col items-center gap-2 px-4 py-6 text-center"
          >
            <Upload aria-hidden className="text-muted-foreground size-6" />
            <span className="text-sm font-medium">Choose a file or drop it here</span>
            {hint !== undefined && (
              <span id={hintId} aria-hidden className="text-muted-foreground text-sm">
                {hint}
              </span>
            )}
            <span aria-hidden className={buttonVariants({ variant: 'outline', size: 'sm' })}>
              Choose file
            </span>
          </label>
        ) : (
          <div className="flex flex-wrap items-center gap-3 p-4">
            {/* Keeps the input named; adds to an outer label, never replaces it. */}
            <label htmlFor={id} className="sr-only">
              Chosen file: {file.name}
            </label>
            <div className="min-w-0 flex-1">
              <p className="break-words text-sm font-medium">{file.name}</p>
              <p className="text-muted-foreground text-sm tabular-nums">{formatSize(file.size)}</p>
              {hint !== undefined && (
                <p id={hintId} className="sr-only">
                  {hint}
                </p>
              )}
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                clear();
                input.current?.focus();
              }}
            >
              Remove
            </Button>
          </div>
        )}
      </div>
      {error !== null && (
        <p id={errorId} role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
    </div>
  );
}
