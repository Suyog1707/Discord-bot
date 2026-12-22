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
  { href: '/dashboard/dislikes', label: 'Not like', icon: ThumbsDown },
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
        <p className="text-muted-foreground px-3 pb-1 pt-4 text-sm">{title}</p>
      )}
      {items.map((item) => {
        const active = isActive(pathname, item);
        const { href, label, icon: Icon } = item;
        return (
          <AppLink
            key={href}
            href={href}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'flex h-10 items-center gap-3 rounded-lg px-3 font-medium transition-colors',
              active
                ? 'bg-sidebar-accent text-sidebar-accent-foreground'
                : 'text-muted-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-foreground',
            )}
          >
            <Icon aria-hidden className={cn('size-[1.125rem]', active && 'text-song')} />
            {label}
            <LinkSpinner className="ml-auto" />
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
      className="bg-popover fixed inset-x-0 bottom-0 z-30 grid h-[calc(62px+env(safe-area-inset-bottom))] grid-cols-5 pb-[env(safe-area-inset-bottom)] md:hidden"
    >
      {tabs.map(({ href, label, icon: Icon, active }) => (
        <AppLink
          key={href}
          href={href}
          aria-current={active ? 'page' : undefined}
          className={cn(
            'flex flex-col items-center justify-center gap-1 text-xs font-medium',
            active ? 'text-foreground' : 'text-muted-foreground',
          )}
        >
          <Icon aria-hidden className={cn('size-5', active && 'text-song')} />
          {label}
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
    <nav aria-label="Library" className="-mx-4 flex gap-1.5 overflow-x-auto px-4 md:hidden">
      {LIBRARY.map((item) => {
        const active = isActive(pathname, item);
        return (
          <AppLink
            key={item.href}
            href={item.href}
            aria-current={active ? 'page' : undefined}
            className={cn(
              'flex h-11 shrink-0 items-center rounded-lg px-4 text-sm font-semibold',
              active ? 'bg-primary text-primary-foreground' : 'bg-secondary text-muted-foreground',
            )}
          >
            {item.label}
          </AppLink>
        );
      })}
    </nav>
  );
}
