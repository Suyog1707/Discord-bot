import 'server-only';

/**
 * How pages and server actions reach their data: `data('listPlaylists')`.
 *
 * Beside the database this runs the service directly. On Vercel it asks the
 * backend. Pages must use this and never import a service or the database,
 * because Vercel has neither.
 */
import { cookies } from 'next/headers';

import { readSessionCookie } from '@/lib/auth/session-cookie';
import { requireUser } from '@/lib/auth/session';
import { usesRemoteBackend } from '@/lib/backend';

import { encodeData } from './codec';
import type { Operations } from './operations';
import { callBackend } from './remote';

type Args<TName extends keyof Operations> =
  Parameters<Operations[TName]['run']> extends [unknown, ...infer TArgs] ? TArgs : [];
type Result<TName extends keyof Operations> = Awaited<ReturnType<Operations[TName]['run']>>;

export async function data<TName extends keyof Operations>(
  name: TName,
  ...args: Args<TName>
): Promise<Result<TName>> {
  if (usesRemoteBackend()) {
    return (await callBackend('POST', name, encodeData(args))) as Result<TName>;
  }
  const [{ runOperation }, user, store] = await Promise.all([
    // Loaded on demand so the website never pulls in the database client.
    import('./operations'),
    requireUser(),
    cookies(),
  ]);
  const context = { userId: user.id, sessionToken: readSessionCookie(store)?.value ?? null };
  return (await runOperation(name, context, args)) as Result<TName>;
}
