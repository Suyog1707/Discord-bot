import type * as React from 'react';

import { cn } from '@/lib/utils';

import { controlStyles } from './input';

function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(controlStyles, 'block h-auto min-h-24 resize-y py-2', className)}
      {...props}
    />
  );
}

export { Textarea };
