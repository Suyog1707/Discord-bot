import type * as React from 'react';

import { cn } from '@/lib/utils';

/** The look shared by every boxed control: input, textarea, select trigger. */
export const controlStyles =
  'border-control hover:border-control-strong focus:border-control-strong aria-invalid:border-destructive bg-card placeholder:text-muted-foreground md:pointer-fine:text-sm h-11 w-full min-w-0 rounded-lg border px-3 text-base transition-colors focus-visible:outline-offset-0 disabled:cursor-not-allowed disabled:opacity-50';

function Input({ className, type, ...props }: React.ComponentProps<'input'>) {
  return (
    <input
      type={type}
      data-slot="input"
      className={cn(
        controlStyles,
        'file:text-foreground file:bg-secondary selection:bg-primary selection:text-primary-foreground flex py-1 file:mr-3 file:h-8 file:rounded-md file:px-3 file:text-sm file:font-medium',
        className,
      )}
      {...props}
    />
  );
}

export { Input };
