'use client';

import { Loader2, X } from 'lucide-react';
import { useFormStatus } from 'react-dom';

import { Button } from '@/components/ui/button';

/** The small remove control at the end of a song row, inside its own form. */
export function RemoveButton({ title }: { title: string }) {
  const { pending } = useFormStatus();
  return (
    <Button
      type="submit"
      size="icon"
      variant="ghost"
      disabled={pending}
      aria-label={`Remove ${title}`}
      title="Remove"
    >
      {pending ? <Loader2 aria-hidden className="animate-spin" /> : <X aria-hidden />}
    </Button>
  );
}
