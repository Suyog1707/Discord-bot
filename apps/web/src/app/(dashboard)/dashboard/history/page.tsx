import { History } from 'lucide-react';
import type { Metadata } from 'next';
import { revalidatePath } from 'next/cache';

import { requireUserOrRedirect } from '@/lib/auth/session';
import {
  clearHistory,
  countHistory,
  listHistory,
  removeHistoryEntry,
} from '@/lib/services/history';
import { formatDuration } from '@/lib/utils';
import { ClearHistoryButton } from '@/components/dashboard/clear-history-button';
import { Command, EmptyState, PageHeader } from '@/components/dashboard/page-header';
import { RemoveButton } from '@/components/dashboard/remove-button';
import { TrackRow } from '@/components/dashboard/track-row';

export const metadata: Metadata = { title: 'History' };
export const dynamic = 'force-dynamic';

const PATH = '/dashboard/history';

/** Same-day plays show a clock, older ones a date — the usual "when" at a glance. */
function formatPlayedAt(playedAt: Date): string {
  const now = new Date();
  const sameDay =
    playedAt.getFullYear() === now.getFullYear() &&
    playedAt.getMonth() === now.getMonth() &&
    playedAt.getDate() === now.getDate();

  return sameDay
    ? playedAt.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })
    : playedAt.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

export default async function HistoryPage() {
  const user = await requireUserOrRedirect(PATH);
  const [history, total] = await Promise.all([listHistory(user.id), countHistory(user.id)]);
  // The list is capped, and a cap nobody is told about reads as "this is all of
  // it" — which would make the count above quietly wrong for a heavy listener.
  const truncated = total > history.length;

  async function removeOne(formData: FormData) {
    'use server';
    const actor = await requireUserOrRedirect(PATH);
    const historyId = formData.get('historyId');
    if (typeof historyId === 'string' && historyId !== '') {
      await removeHistoryEntry(actor.id, historyId);
    }
    revalidatePath(PATH);
  }

  async function removeAll() {
    'use server';
    const actor = await requireUserOrRedirect(PATH);
    await clearHistory(actor.id);
    revalidatePath(PATH);
  }

  return (
    <div className="flex flex-col gap-7">
      <PageHeader
        title="History"
        description="Tracks you actually listened to. A play is listed once more than half of it has been heard, so skips and tracks that failed to stream never show up here."
      />

      {history.length === 0 ? (
        <EmptyState icon={History} title="Nothing listened to yet">
          Play something in Discord with <Command>/play</Command>. Once a track passes its halfway
          point it lands here.
        </EmptyState>
      ) : (
        <section className="flex flex-col gap-3">
          <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <p className="text-muted-foreground">
              {truncated
                ? `Newest ${String(history.length)} of ${String(total)} tracks listened to`
                : `${String(total)} track${total === 1 ? '' : 's'} listened to`}
            </p>
            <ClearHistoryButton action={removeAll} count={total} />
          </div>
          <ol className="-mx-2">
            {history.map((entry, index) => (
              <TrackRow
                key={entry.id}
                lead={index + 1}
                title={entry.title}
                author={entry.author}
                uri={entry.uri}
                cover={entry.artworkUrl}
                meta={
                  <>
                    <span title={entry.playedAt.toISOString()}>
                      {formatPlayedAt(entry.playedAt)}
                    </span>
                    <span>{formatDuration(entry.durationMs)}</span>
                  </>
                }
                action={
                  <form action={removeOne}>
                    <input type="hidden" name="historyId" value={entry.id} />
                    <RemoveButton title={entry.title} />
                  </form>
                }
              />
            ))}
          </ol>
        </section>
      )}
    </div>
  );
}
