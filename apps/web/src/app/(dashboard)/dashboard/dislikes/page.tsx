import type { Metadata } from 'next';
import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';

import { DislikesManager } from '@/components/dashboard/dislikes-manager';
import { PageHeader } from '@/components/dashboard/page-header';
import { errorResult } from '@/lib/action-result';
import { requireUserOrRedirect } from '@/lib/auth/session';
import { data } from '@/lib/data';
import { loadPage } from '@/lib/load-page';
import { parseSongQuery } from '@/lib/song-sort';

export const metadata: Metadata = { title: 'Disliked' };
export const dynamic = 'force-dynamic';

const PATH = '/dashboard/dislikes';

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

async function takeOut(trackKeys: string[]) {
  'use server';
  return change(async () => ({
    undoToken: (await data('takeOutDislikes', trackKeys)).undoToken,
  }));
}

async function restore(undoToken: string) {
  'use server';
  return change(async () => {
    await data('restoreDislikes', undoToken);
    return {};
  });
}

/** The songs autoplay must never bring back. */
export default async function DislikesPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string | string[]; sort?: string | string[] }>;
}) {
  const query = parseSongQuery(await searchParams);
  const initial = await loadPage(PATH, () => data('pageDislikes', query));

  return (
    <div className="flex flex-col gap-7">
      <PageHeader
        title="Disliked"
        description="Songs you disliked, in Discord or here, never come back through autoplay. Skips are not dislikes: a skip only nudges what gets suggested, this shuts a song out entirely."
      />
      <DislikesManager initial={initial} initialQuery={query} takeOut={takeOut} restore={restore} />
    </div>
  );
}
