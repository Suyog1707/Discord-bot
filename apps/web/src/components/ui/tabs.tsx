import type Link from 'next/link';
import type { ComponentProps, ReactNode } from 'react';

import { AppLink } from '@/components/navigation/app-link';
import { cn } from '@/lib/utils';

/** The look of one tab, for links here and for button-based tabs elsewhere. */
export function tabStyles({ active }: { active: boolean }): string {
  return cn(
    // Inset outline: the scrolling row would clip an offset one.
    'md:pointer-fine:h-9 inline-flex h-11 shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-lg px-3.5 text-sm font-semibold transition-colors focus-visible:-outline-offset-2',
    active
      ? 'bg-brand-soft text-brand'
      : 'bg-secondary text-muted-foreground hover:text-foreground',
  );
}

export function TabNav({
  label,
  className,
  children,
}: {
  label: string;
  className?: string | undefined;
  children: ReactNode;
}) {
  return (
    <nav aria-label={label} className={cn('flex flex-nowrap gap-2 overflow-x-auto', className)}>
      {children}
    </nav>
  );
}

export function TabLink({
  href,
  active,
  scroll,
  children,
  className,
}: {
  href: ComponentProps<typeof Link>['href'];
  active: boolean;
  /** `false` keeps the page where it is, for tabs that change only a part of it. */
  scroll?: boolean | undefined;
  children: ReactNode;
  className?: string | undefined;
}) {
  return (
    <AppLink
      href={href}
      {...(scroll !== undefined && { scroll })}
      aria-current={active ? 'page' : undefined}
      className={cn(tabStyles({ active }), className)}
    >
      {children}
    </AppLink>
  );
}
