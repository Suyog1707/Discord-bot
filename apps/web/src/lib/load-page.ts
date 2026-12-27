import 'server-only';

import { requireUserOrRedirect, withDiscordLink } from '@/lib/auth/session';

/**
 * A page's data, asked for while the session is still being checked, so the two
 * trips to the backend run together. A signed-out visitor is redirected to sign
 * in and never sees the data's error.
 */
export async function loadPage<T>(path: string, load: () => Promise<T>): Promise<T> {
  // Wrapped so that a loader which throws at once becomes a rejection too.
  const pending = (async () => load())();
  // Handled below; this only stops an early failure counting as unhandled.
  pending.catch(() => undefined);
  await requireUserOrRedirect(path);
  return withDiscordLink(path, () => pending);
}
