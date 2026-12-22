import { SignOutButton } from '@/components/auth/sign-out-button';
import { UserBadge } from '@/components/auth/user-badge';
import { MiniPlayer } from '@/components/dashboard/mini-player';
import { DashboardNav, LibraryTabs, MobileNav } from '@/components/dashboard/nav';
import { Logo } from '@/components/logo';
import { AppLink } from '@/components/navigation/app-link';
import { ThemeToggle } from '@/components/theme/theme-toggle';
import { requireUserOrRedirect } from '@/lib/auth/session';

/**
 * Authenticated shell: sidebar on wide screens, bottom tabs on phones, and the
 * player bar under both.
 *
 * This layout is the authoritative auth boundary: the middleware only checks
 * cookie presence, this validates the session against the database and
 * redirects to /login when it is missing or expired.
 */
export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  const user = await requireUserOrRedirect('/dashboard');

  return (
    <div className="flex min-h-dvh">
      <a
        href="#content"
        className="bg-primary text-primary-foreground sr-only z-50 rounded-lg px-4 py-3 font-semibold focus:not-sr-only focus:fixed focus:left-4 focus:top-4"
      >
        Skip to content
      </a>
      <aside className="bg-sidebar text-sidebar-foreground sticky top-0 hidden h-[calc(100dvh-var(--bars))] w-60 shrink-0 flex-col overflow-y-auto p-3 md:flex">
        <AppLink href="/dashboard" className="flex h-12 shrink-0 items-center px-2 pb-1">
          <Logo />
        </AppLink>
        <div className="pt-3">
          <DashboardNav />
        </div>
        <div className="mt-auto flex flex-col gap-1 pt-6">
          <UserBadge user={user} />
          <div className="flex items-center justify-between">
            <SignOutButton />
            <ThemeToggle />
          </div>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-16 items-center justify-between px-4 md:hidden">
          <AppLink href="/dashboard" className="flex h-11 items-center">
            <Logo />
          </AppLink>
          <ThemeToggle />
        </header>
        <main
          id="content"
          className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-6 px-4 pb-[calc(var(--bars)+3rem)] pt-2 md:px-10 md:pt-9"
        >
          <LibraryTabs />
          {children}
        </main>
      </div>
      <MiniPlayer />
      <MobileNav />
    </div>
  );
}
