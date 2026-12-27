'use client';

import { useEffect } from 'react';

import { Button } from '@/components/ui/button';

/**
 * A failed dashboard page, shown inside the shell so the sidebar and player
 * stay. Same wording as `app/error.tsx`; only the digest is shown, for support
 * to match against server logs.
 */
export default function DashboardError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error('Unhandled UI error:', error);
  }, [error]);

  return (
    <div className="mx-auto flex w-full max-w-lg flex-1 flex-col items-center justify-center gap-4 px-2 text-center">
      <h1 className="text-3xl font-semibold tracking-tight">Something went wrong</h1>
      <p className="text-muted-foreground">
        An unexpected error occurred. Please try again. If it keeps happening, contact support.
      </p>
      {error.digest !== undefined && (
        <p className="text-muted-foreground font-mono text-xs">Reference: {error.digest}</p>
      )}
      <Button size="lg" className="mt-2" onClick={reset}>
        Try again
      </Button>
    </div>
  );
}
