'use client';

import * as Menu from '@radix-ui/react-dropdown-menu';
import { Ellipsis } from 'lucide-react';
import { Children, type ComponentProps, type ReactNode } from 'react';

import { cn } from '@/lib/utils';

import { Button } from './button';
import { menuItemStyles, panelStyles, sheetStyles } from './panel';

const DropdownMenu = Menu.Root;
const DropdownMenuTrigger = Menu.Trigger;

function DropdownMenuContent({
  className,
  align = 'end',
  sideOffset = 6,
  ...props
}: ComponentProps<typeof Menu.Content>) {
  return (
    <Menu.Portal>
      <Menu.Content
        data-sheet=""
        align={align}
        sideOffset={sideOffset}
        className={cn(
          panelStyles,
          'max-h-(--radix-dropdown-menu-content-available-height) max-w-(--radix-dropdown-menu-content-available-width) flex min-w-44 flex-col overflow-y-auto overflow-x-hidden',
          sheetStyles,
          className,
        )}
        {...props}
      />
    </Menu.Portal>
  );
}

/**
 * Bare text in a flex row cannot show an ellipsis, so give it a box. Neighbouring
 * pieces (`Remove from {name}`) share one, or the row's gap would split them.
 */
function boxText(children: ReactNode): ReactNode[] {
  const boxed: ReactNode[] = [];
  let text = '';
  const flush = () => {
    if (!text) return;
    boxed.push(
      <span key={`text-${String(boxed.length)}`} className="min-w-0 truncate">
        {text}
      </span>,
    );
    text = '';
  };
  for (const child of Children.toArray(children)) {
    if (typeof child === 'string' || typeof child === 'number') text += String(child);
    else {
      flush();
      boxed.push(child);
    }
  }
  flush();
  return boxed;
}

function DropdownMenuItem({
  className,
  variant = 'default',
  asChild,
  children,
  ...props
}: ComponentProps<typeof Menu.Item> & { variant?: 'default' | 'destructive' | undefined }) {
  return (
    <Menu.Item
      className={cn(
        menuItemStyles,
        variant === 'destructive' &&
          'text-destructive data-highlighted:text-destructive [&_svg]:text-destructive',
        className,
      )}
      {...(asChild !== undefined && { asChild })}
      {...props}
    >
      {asChild ? children : boxText(children)}
    </Menu.Item>
  );
}

function DropdownMenuSeparator({ className, ...props }: ComponentProps<typeof Menu.Separator>) {
  return (
    <Menu.Separator className={cn('bg-border -mx-1.5 my-1 h-px shrink-0', className)} {...props} />
  );
}

function DropdownMenuLabel({ className, ...props }: ComponentProps<typeof Menu.Label>) {
  return (
    <Menu.Label
      className={cn(
        'text-muted-foreground shrink-0 truncate px-3 py-2 text-xs font-medium',
        className,
      )}
      {...props}
    />
  );
}

/** The "..." button of a row or card, with its menu items as children. */
function MoreMenu({
  label,
  children,
  disabled,
}: {
  label: string;
  children: ReactNode;
  disabled?: boolean | undefined;
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild {...(disabled !== undefined && { disabled })}>
        <Button variant="ghost" size="icon" aria-label={label} disabled={disabled}>
          <Ellipsis aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent>{children}</DropdownMenuContent>
    </DropdownMenu>
  );
}

export {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  MoreMenu,
};
