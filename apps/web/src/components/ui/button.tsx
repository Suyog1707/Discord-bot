import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { Loader2 } from 'lucide-react';
import type * as React from 'react';

import { cn } from '@/lib/utils';

const buttonVariants = cva(
  "aria-invalid:border-destructive inline-flex shrink-0 items-center justify-center gap-2 whitespace-nowrap rounded-lg text-sm font-semibold transition-[background-color,border-color,color,opacity,scale] active:scale-[0.97] disabled:pointer-events-none disabled:opacity-50 [&_svg:not([class*='size-'])]:size-4 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default: 'bg-primary text-primary-foreground hover:bg-primary/88',
        destructive: 'text-destructive hover:bg-destructive/10',
        'destructive-solid': 'bg-destructive text-destructive-foreground hover:bg-destructive/88',
        outline: 'border-control hover:border-control-strong hover:bg-accent border bg-transparent',
        secondary: 'bg-secondary text-secondary-foreground hover:bg-secondary/70',
        ghost: 'text-muted-foreground hover:bg-accent hover:text-foreground',
        link: 'text-foreground underline-offset-4 hover:underline',
      },
      size: {
        // 44px wherever a finger has to hit it; denser only with a mouse.
        default: 'h-11 px-4',
        sm: 'md:pointer-fine:h-9 h-11 gap-1.5 px-3.5',
        lg: 'h-12 px-6 text-base',
        icon: 'md:pointer-fine:size-10 size-11 rounded-full',
      },
    },
    defaultVariants: {
      variant: 'default',
      size: 'default',
    },
  },
);

export interface ButtonProps
  extends React.ComponentProps<'button'>, VariantProps<typeof buttonVariants> {
  /** Render the child element instead of a `<button>`, keeping the styles. */
  asChild?: boolean;
  /** Show a spinner and block presses while work runs. Ignored with `asChild`. */
  loading?: boolean | undefined;
}

/**
 * Button primitive.
 *
 * `asChild` composes styles onto another element — most often a `next/link`
 * anchor — so navigation stays a real link for accessibility and middle-click.
 */
function Button({
  className,
  variant,
  size,
  asChild = false,
  loading = false,
  disabled,
  children,
  ...props
}: ButtonProps) {
  const Comp = asChild ? Slot : 'button';
  const busy = loading && !asChild;

  return (
    <Comp
      data-slot="button"
      className={cn(buttonVariants({ variant, size, className }))}
      disabled={busy || disabled}
      aria-busy={busy || undefined}
      {...props}
    >
      {busy ? (
        <>
          <Loader2 aria-hidden className="animate-spin" />
          {children}
        </>
      ) : (
        children
      )}
    </Comp>
  );
}

export { Button, buttonVariants };
