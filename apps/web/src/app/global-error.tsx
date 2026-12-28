'use client';

import { useState } from 'react';

import ErrorBoundary from './error';

import './globals.css';

/**
 * Last resort, for a crash above every other error page. It replaces the root
 * layout, so it takes over the theme and fonts the page had.
 */
export default function GlobalError(props: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const [classes] = useState(() =>
    typeof document === 'undefined'
      ? { html: 'dark', body: 'min-h-dvh font-sans' }
      : { html: document.documentElement.className, body: document.body.className },
  );
  return (
    <html lang="en" className={classes.html} suppressHydrationWarning>
      <body className={classes.body}>
        <ErrorBoundary {...props} />
      </body>
    </html>
  );
}
