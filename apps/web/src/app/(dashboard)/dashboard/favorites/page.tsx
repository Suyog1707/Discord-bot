import type { Metadata } from 'next';
import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';

import { FavoritesList } from '@/components/dashboard/favorites-list';
import { Command, PageHeader } from '@/components/dashboard/page-header';
import { errorResult } from '@/lib/action-result';
import { requireUserOrRedirect } from '@/lib/auth/session';
import { data } from '@/lib/data';
import { loadPage } from '@/lib/load-page';
import { parseSongQuery } from '@/lib/song-sort';

export const metadata: Metadata = { title: 'Favorites' };
export const dynamic = 'force-dynamic';

const PATH = '/dashboard/favorites';

/** Run a change for the signed-in user and report it to the list. */
async function change<T extends object>(run: () => Promise<T>) {
  try {
    await requireUserOrRedirect(PATH);
    const result = await run();
    // The whole dashboard, so no cached page still shows a removed song.
    revalidatePath('/dashboard', 'layout');
    return { status: 'done' as const, ...result };
  } catch (error) {
    unstable_rethrow(error);
    const result = errorResult(error);
    return { status: 'error' as const, message: result.status === 'error' ? result.message : '' };
  }
}

async function takeOut(id: string) {
  'use server';
  return change(async () => ({ undoToken: (await data('takeOutFavorite', id)).undoToken }));
}

async function restore(undoToken: string) {
  'use server';
  return change(async () => {
    await data('restoreFavorite', undoToken);
    return {};
  });
}

export default async function FavoritesPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string | string[]; sort?: string | string[] }>;
}) {
  const query = parseSongQuery(await searchParams);
  const initial = await loadPage(PATH, () => data('pageFavorites', query));

  return (
    <div className="flex flex-col gap-7">
      <PageHeader
        title="Favorites"
        description={
          <>
            Tracks you saved with <Command>/favorite add</Command>. Queue them all in Discord with{' '}
            <Command>/favorite play</Command>.
          </>
        }
      />
      <FavoritesList initial={initial} initialQuery={query} takeOut={takeOut} restore={restore} />
    </div>
  );
}
