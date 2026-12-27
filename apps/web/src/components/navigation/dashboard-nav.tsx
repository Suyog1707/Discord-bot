'use client';

import {
  BarChart3,
  Heart,
  History,
  Home,
  Library,
  ListMusic,
  Server,
  Settings,
  ThumbsDown,
  type LucideIcon,
} from 'lucide-react';
import { usePathname } from 'next/navigation';

import { AppLink } from '@/components/navigation/app-link';
import { LinkSpinner } from '@/components/navigation/route-progress';
import { TabLink, TabNav } from '@/components/ui/tabs';
import { cn } from '@/lib/utils';

interface NavItem {
  readonly href: string;
  readonly label: string;
  readonly icon: LucideIcon;
}

const OVERVIEW: NavItem = { href: '/dashboard', label: 'Overview', icon: Home };
const SERVERS: NavItem = { href: '/dashboard/servers', label: 'Servers', icon: Server };
const PLAYLISTS: NavItem = { href: '/dashboard/playlists', label: 'Playlists', icon: ListMusic };
const LIBRARY: readonly NavItem[] = [
  PLAYLISTS,
  { href: '/dashboard/favorites', label: 'Favorites', icon: Heart },
  { href: '/dashboard/dislikes', label: 'Disliked', icon: ThumbsDown },
  { href: '/dashboard/history', label: 'History', icon: History },
];
const ANALYTICS: NavItem = { href: '/dashboard/analytics', label: 'Analytics', icon: BarChart3 };
const SETTINGS: NavItem = { href: '/dashboard/settings', label: 'Settings', icon: Settings };

function isActive(pathname: string, { href }: NavItem): boolean {
  return pathname === href || (href !== OVERVIEW.href && pathname.startsWith(`${href}/`));
}

function SidebarGroup({ title, items }: { title?: string; items: readonly NavItem[] }) {
  const pathname = usePathname();
  return (
    <div className="flex flex-col gap-0.5">
      {title !== undefined && (
        <>
          <p className="text-muted-foreground px-3 pb-1 pt-4 text-sm max-lg:hidden">{title}</p>
          {/* The icon-only sidebar has no room for the title. */}
          <hr className="mx-2 my-2 lg:hidden" />
        </>
      )}
      {items.map((item) => {
        const active = isActive(pathname, item);
        const { href, label, icon: Icon } = item;
        return (
          <AppLink
            key={href}
            href={href}
            title={label}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'lg:pointer-fine:h-10 relative flex h-11 items-center gap-3 rounded-lg px-3 font-medium transition-colors max-lg:justify-center max-lg:px-0',
              active
                ? 'bg-sidebar-accent text-sidebar-accent-foreground'
                : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-foreground',
            )}
          >
            <Icon aria-hidden className={cn('size-[1.125rem] shrink-0', active && 'text-brand')} />
            <span className="max-lg:sr-only">{label}</span>
            {/* Out of the flow below lg, so the icon stays centred. */}
            <LinkSpinner className="ml-auto max-lg:absolute max-lg:right-0.5 max-lg:top-0.5" />
          </AppLink>
        );
      })}
    </div>
  );
}

export function DashboardNav() {
  return (
    <nav aria-label="Dashboard">
      <SidebarGroup items={[OVERVIEW, SERVERS]} />
      <SidebarGroup title="Library" items={LIBRARY} />
      <SidebarGroup title="Account" items={[ANALYTICS, SETTINGS]} />
    </nav>
  );
}

/** Bottom tabs on phones, where the sidebar has no room. */
export function MobileNav() {
  const pathname = usePathname();
  const inLibrary = LIBRARY.some((item) => isActive(pathname, item));
  const tabs = [
    { ...OVERVIEW, active: isActive(pathname, OVERVIEW) },
    { ...SERVERS, active: isActive(pathname, SERVERS) },
    { ...PLAYLISTS, label: 'Library', icon: Library, active: inLibrary },
    { ...ANALYTICS, active: isActive(pathname, ANALYTICS) },
    { ...SETTINGS, active: isActive(pathname, SETTINGS) },
  ];
  return (
    <nav
      aria-label="Main"
      data-mobile-nav
      className="bg-popover fixed inset-x-0 bottom-0 z-30 grid h-[calc(62px+env(safe-area-inset-bottom,0px))] grid-cols-5 pb-[env(safe-area-inset-bottom,0px)] sm:hidden"
    >
      {tabs.map(({ href, label, icon: Icon, active }) => (
        <AppLink
          key={href}
          href={href}
          aria-current={active ? 'page' : undefined}
          className={cn(
            // Inset outline: an offset one is cut off at the screen edge.
            'flex min-w-0 flex-col items-center justify-center gap-1 text-xs font-medium focus-visible:-outline-offset-2',
            active ? 'text-foreground' : 'text-muted-foreground',
          )}
        >
          <Icon aria-hidden className={cn('size-5', active && 'text-brand')} />
          <span className="max-w-full truncate px-0.5">{label}</span>
        </AppLink>
      ))}
    </nav>
  );
}

/** Switches between the library pages on phones; the sidebar does it elsewhere. */
export function LibraryTabs() {
  const pathname = usePathname();
  if (!LIBRARY.some((item) => item.href === pathname)) return null;
  return (
    <TabNav label="Library" className="-mx-4 shrink-0 px-4 sm:hidden">
      {LIBRARY.map((item) => (
        <TabLink key={item.href} href={item.href} active={isActive(pathname, item)}>
          {item.label}
        </TabLink>
      ))}
    </TabNav>
  );
}
