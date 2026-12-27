import { Fragment } from 'react';

import { MiniPlayer } from '@/components/dashboard/mini-player';
import { Logo, LogoMark } from '@/components/logo';
import { AppLink } from '@/components/navigation/app-link';
import { DashboardNav, LibraryTabs, MobileNav } from '@/components/navigation/dashboard-nav';
import { SidebarAccount } from '@/components/navigation/sidebar-account';
import { ThemeToggle } from '@/components/theme/theme-toggle';
import { requireUserOrRedirect } from '@/lib/auth/session';
import { SITE } from '@/lib/site';

/**
 * Authenticated shell, with the player bar under everything. By width:
 * below 640px bottom tabs and one column; from 640px an icon-only sidebar;
 * from 1024px the full sidebar; from 1440px the content stops growing.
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
        className="bg-primary text-primary-foreground sr-only z-50 rounded-lg font-semibold focus:not-sr-only focus:fixed focus:left-4 focus:top-4 focus:px-4 focus:py-3"
      >
        Skip to content
      </a>
      {/* The left inset keeps a landscape phone's notch off the icons. */}
      <aside
        aria-label="Sidebar"
        className="bg-sidebar text-sidebar-foreground sticky top-0 hidden h-[calc(100dvh-var(--bars))] w-[calc(4.5rem+env(safe-area-inset-left,0px))] shrink-0 flex-col overflow-y-auto py-3 pl-[calc(0.75rem+env(safe-area-inset-left,0px))] pr-3 sm:flex lg:w-[calc(15rem+env(safe-area-inset-left,0px))]"
      >
        <AppLink
          href="/dashboard"
          aria-label={SITE.name}
          className="flex h-12 shrink-0 items-center pb-1 max-lg:justify-center lg:px-2"
        >
          <LogoMark className="lg:hidden" />
          <Logo className="max-lg:hidden" />
        </AppLink>
        <div className="pt-3">
          <DashboardNav />
        </div>
        <div className="mt-auto pt-6">
          <SidebarAccount user={user} />
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-16 items-center justify-between px-4 sm:hidden">
          <AppLink href="/dashboard" className="flex h-11 items-center">
            <Logo />
          </AppLink>
          <ThemeToggle />
        </header>
        {/* max-w-7xl is 80rem: less 2 x 2.5rem padding, content caps at 1200px. */}
        <main
          id="content"
          // Focusable so the skip link really moves focus here.
          tabIndex={-1}
          className="mx-auto flex w-full max-w-7xl flex-1 flex-col gap-6 px-4 pb-[calc(var(--bars)+3rem)] pt-2 outline-none sm:pl-6 sm:pr-[calc(1.5rem+env(safe-area-inset-right,0px))] sm:pt-9 lg:pl-10 lg:pr-[calc(2.5rem+env(safe-area-inset-right,0px))]"
        >
          <LibraryTabs />
          {/* The slot can still be loading at hydration. React then replays whatever suspended,
              and replaying <main> itself loses the hydration position (error #418). A keyed
              Fragment takes that place; React unwraps an unkeyed one. */}
          <Fragment key="page">{children}</Fragment>
        </main>
      </div>
      <MiniPlayer />
      <MobileNav />
    </div>
  );
}
