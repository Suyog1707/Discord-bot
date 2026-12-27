import { LogOut } from 'lucide-react';
import Image from 'next/image';

import { ThemeToggle } from '@/components/theme/theme-toggle';
import { Button } from '@/components/ui/button';
import type { SessionUser } from '@/lib/auth/session';
import { signOut } from '@/lib/auth/sign-out';

/** Who is signed in, sign out and theme, at the bottom of the sidebar. */
export function SidebarAccount({ user }: { user: SessionUser }) {
  return (
    <div className="flex flex-col gap-1 max-lg:items-center">
      <div className="flex items-center gap-3 rounded-lg px-2 py-1.5 max-lg:px-0">
        <span title={user.username} className="flex shrink-0">
          {user.image != null ? (
            <Image src={user.image} alt="" width={32} height={32} className="size-8 rounded-full" />
          ) : (
            <span
              aria-hidden
              className="bg-secondary text-foreground flex size-8 items-center justify-center rounded-full text-sm font-semibold uppercase"
            >
              {user.username.slice(0, 1)}
            </span>
          )}
        </span>
        <div className="min-w-0 max-lg:sr-only">
          <p className="truncate text-sm font-medium">{user.username}</p>
          {user.email != null && (
            <p className="text-muted-foreground truncate text-xs">{user.email}</p>
          )}
        </div>
      </div>
      <div className="flex items-center justify-between max-lg:flex-col max-lg:gap-1">
        {/* A server action form: signing out works without client JS. */}
        <form
          action={async () => {
            'use server';
            await signOut();
          }}
        >
          <Button
            type="submit"
            variant="ghost"
            title="Sign out"
            className="max-lg:w-11 max-lg:px-0"
          >
            <LogOut aria-hidden />
            <span className="max-lg:sr-only">Sign out</span>
          </Button>
        </form>
        {/* Important: the icon size shrinks for a mouse, the rail keeps 44px. */}
        <ThemeToggle className="max-lg:size-11!" />
      </div>
    </div>
  );
}
