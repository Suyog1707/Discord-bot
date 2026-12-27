import type { Metadata } from 'next';
import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';

import { HistoryList } from '@/components/dashboard/history-list';
import { PageHeader } from '@/components/dashboard/page-header';
import { errorResult } from '@/lib/action-result';
import { requireUserOrRedirect } from '@/lib/auth/session';
import { data } from '@/lib/data';
import { loadPage } from '@/lib/load-page';
import { parseSongQuery } from '@/lib/song-sort';

export const metadata: Metadata = { title: 'History' };
export const dynamic = 'force-dynamic';

const PATH = '/dashboard/history';

/** Run a change for the signed-in user and report it to the list. */
async function change(run: () => Promise<unknown>) {
  try {
    await requireUserOrRedirect(PATH);
    await run();
    // The whole dashboard, so no cached page still shows a removed song.
    revalidatePath('/dashboard', 'layout');
    return { status: 'done' as const };
  } catch (error) {
    unstable_rethrow(error);
    const result = errorResult(error);
    return { status: 'error' as const, message: result.status === 'error' ? result.message : '' };
  }
}

async function removeEntry(id: string) {
  'use server';
  return change(() => data('removeHistoryEntry', id));
}

async function clearAll() {
  'use server';
  return change(() => data('clearHistory'));
}

export default async function HistoryPage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string | string[]; sort?: string | string[] }>;
}) {
  const query = parseSongQuery(await searchParams);
  const initial = await loadPage(PATH, () => data('pageHistory', query));

  return (
    <div className="flex flex-col gap-7">
      <PageHeader
        title="History"
        description="Tracks you actually listened to. A play is listed once more than half of it has been heard, so skips and tracks that failed to stream never show up here."
      />
      <HistoryList
        initial={initial}
        initialQuery={query}
        removeEntry={removeEntry}
        clearAll={clearAll}
      />
    </div>
  );
}
