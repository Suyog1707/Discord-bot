import type { ReactNode } from 'react';

import { cn } from '@/lib/utils';

import { Label } from './label';

export interface FieldControlProps {
  id: string;
  'aria-describedby': string | undefined;
  'aria-invalid': true | undefined;
}

export interface FieldProps {
  id: string;
  label: ReactNode;
  help?: ReactNode;
  error?: ReactNode;
  className?: string | undefined;
  children: (control: FieldControlProps) => ReactNode;
}

const present = (node: ReactNode) =>
  node !== undefined && node !== null && node !== false && node !== '';

/** A labelled control with its help text, or its error in the help's place. */
export function Field({ id, label, help, error, className, children }: FieldProps) {
  const invalid = present(error);
  const noteId = invalid ? `${id}-error` : present(help) ? `${id}-help` : undefined;

  return (
    <div className={cn('flex min-w-0 flex-col gap-2', className)}>
      <Label htmlFor={id}>{label}</Label>
      {children({ id, 'aria-describedby': noteId, 'aria-invalid': invalid ? true : undefined })}
      {noteId !== undefined && (
        <p
          id={noteId}
          role={invalid ? 'alert' : undefined}
          className={cn('text-sm', invalid ? 'text-destructive' : 'text-muted-foreground')}
        >
          {invalid ? error : help}
        </p>
      )}
    </div>
  );
}
