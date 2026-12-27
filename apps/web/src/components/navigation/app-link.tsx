'use client';

/**
 * `next/link` that reports its pending state to the global progress bar.
 *
 * Use this for in-app navigation; plain `next/link` stays correct, it just
 * navigates without lighting up the top bar.
 *
 * The linked page is loaded in the background only once the link is hovered or
 * focused, so a screen full of links does not ask the server for all of them.
 * `prefetch` then works as on `Link`: `true` loads the whole page.
 */
import Link from 'next/link';
import * as React from 'react';

import { LinkPendingSignal } from './route-progress';

export function AppLink({
  children,
  prefetch = null,
  onMouseEnter,
  onFocus,
  ...props
}: React.ComponentProps<typeof Link>) {
  const [intent, setIntent] = React.useState(false);
  return (
    <Link
      {...props}
      // `false` also stops Next's own hover loading, so it is lifted on intent.
      prefetch={intent ? prefetch : false}
      onMouseEnter={(event) => {
        setIntent(true);
        onMouseEnter?.(event);
      }}
      onFocus={(event) => {
        setIntent(true);
        onFocus?.(event);
      }}
    >
      {children}
      <LinkPendingSignal />
    </Link>
  );
}
