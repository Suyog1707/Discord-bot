'use client';

import { useRef, useState, type ReactNode } from 'react';
import { signIn } from 'next-auth/react';
import { Button, type ButtonProps } from '@/components/ui/button';

/** Use the stable, CSRF-protected auth API instead of build-specific Server Actions. */
export function DiscordSignInButton({
  redirectTo,
  className,
  size = 'lg',
  variant,
  children,
}: {
  redirectTo: string;
  className?: string;
  size?: ButtonProps['size'];
  variant?: ButtonProps['variant'];
  children: ReactNode;
}) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function connect() {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await signIn('discord', { redirectTo });
    } catch {
      setFailed(true);
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  return (
    <div className="relative">
      <Button
        size={size}
        variant={variant}
        type="button"
        className={className}
        disabled={busy}
        onClick={() => {
          void connect();
        }}
      >
        {busy ? 'Connecting to Discord…' : children}
      </Button>
      {failed && (
        // Floats under the button so a header it sits in does not jump.
        <p
          role="alert"
          className="bg-popover text-destructive absolute right-0 top-full z-10 mt-2 w-max max-w-72 rounded-lg px-3 py-2 text-sm shadow-lg shadow-black/15"
        >
          Could not start Discord sign-in. Please try again.
        </p>
      )}
    </div>
  );
}
