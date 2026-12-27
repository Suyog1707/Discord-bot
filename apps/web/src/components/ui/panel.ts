/** Class strings shared by the floating panels: menus, selects and popovers. */

export const panelStyles =
  'bg-popover text-popover-foreground ring-border z-50 rounded-xl p-1.5 shadow-lg shadow-black/20 ring-1 ' +
  'data-[state=open]:animate-in data-[state=open]:fade-in-0 data-[state=open]:zoom-in-95 ' +
  'data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95';

/**
 * Bottom sheet on phones, for content that also carries `data-sheet` (globals.css
 * pins it there). The scrim is a shadow spread, so it needs no extra element;
 * `shadow-scrim` stops `shadow-black/20` from recolouring it.
 */
export const sheetStyles =
  'max-sm:w-full max-sm:max-w-none max-sm:max-h-[75dvh] max-sm:rounded-b-none max-sm:p-2 ' +
  'max-sm:pb-[max(0.5rem,env(safe-area-inset-bottom))] ' +
  'max-sm:shadow-[0_0_0_100vmax_var(--scrim)] max-sm:shadow-scrim';

/** Highlight is the focus mark for Radix items, hence `outline-none`. */
export const menuItemStyles =
  'flex h-11 w-full shrink-0 cursor-default items-center gap-2.5 rounded-lg px-3 text-sm font-medium outline-none select-none md:pointer-fine:h-9 ' +
  'data-highlighted:bg-accent data-highlighted:text-foreground data-disabled:pointer-events-none data-disabled:opacity-50 ' +
  '[&_svg]:text-muted-foreground [&_svg]:size-4 [&_svg]:shrink-0';
