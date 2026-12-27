import type { Metadata, Viewport } from 'next';
import { Geist_Mono, Onest } from 'next/font/google';

import { RouteProgress } from '@/components/navigation/route-progress';
import { ScrollToTop } from '@/components/navigation/scroll-to-top';
import { Toaster } from '@/components/ui/toast';

import { SITE } from '@/lib/site';
import { THEME_COLORS, THEME_INIT_SCRIPT } from '@/lib/theme';

import './globals.css';

/**
 * `next/font` self-hosts these at build time, so there is no render-blocking
 * request to Google and no layout shift from a late font swap.
 */
const onest = Onest({ variable: '--font-onest', subsets: ['latin'], display: 'swap' });
const geistMono = Geist_Mono({
  variable: '--font-geist-mono',
  subsets: ['latin'],
  display: 'swap',
});

export const metadata: Metadata = {
  title: { default: SITE.name, template: `%s - ${SITE.name}` },
  description: SITE.description,
  applicationName: SITE.name,
  robots: { index: true, follow: true },
};

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
  themeColor: THEME_COLORS.dark,
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    // Dark is the default; the inline script swaps in a saved choice before the
    // first paint, which is why the class may differ from the server's.
    <html lang="en" className="dark" suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: THEME_INIT_SCRIPT }} />
      </head>
      <body className={`${onest.variable} ${geistMono.variable} min-h-dvh font-sans`}>
        <RouteProgress />
        <ScrollToTop />
        {children}
        <Toaster />
      </body>
    </html>
  );
}
