import { PageHeaderSkeleton } from '@/components/dashboard/skeletons';
import { Skeleton } from '@/components/ui/skeleton';
import { TrackListSkeleton } from '@/components/ui/track-row';

/** Analytics: header, filters, three figures, the chart and the two song lists. */
export default function AnalyticsLoading() {
  return (
    <div className="flex flex-col gap-8">
      <PageHeaderSkeleton />
      <div className="flex flex-col gap-3">
        {[0, 1].map((row) => (
          <div key={row} className="flex gap-2">
            <Skeleton className="md:pointer-fine:h-9 h-11 w-24 rounded-lg" />
            <Skeleton className="md:pointer-fine:h-9 h-11 w-24 rounded-lg" />
            <Skeleton className="md:pointer-fine:h-9 h-11 w-24 rounded-lg" />
          </div>
        ))}
      </div>
      <div className="flex flex-wrap gap-x-14 gap-y-5">
        {[0, 1, 2].map((figure) => (
          <Skeleton key={figure} className="h-16 w-28" />
        ))}
      </div>
      <div className="flex flex-col gap-3">
        <Skeleton className="h-7 w-36" />
        {/* As the chart: room for the reading, the plot, its dates, the note, the table line. */}
        <div className="flex flex-col gap-2">
          <div className="pt-14">
            <Skeleton className="h-40 w-full" />
            <Skeleton className="mt-2 h-4 w-full" />
          </div>
          <Skeleton className="h-5 w-32" />
          <div className="flex h-11 items-center">
            <Skeleton className="h-4 w-28" />
          </div>
        </div>
      </div>
      <div className="grid grid-cols-1 gap-10 xl:grid-cols-2">
        {[true, false].map((lead) => (
          <div key={String(lead)} className="flex flex-col gap-3">
            <Skeleton className="h-7 w-32" />
            <div className="-mx-2">
              <TrackListSkeleton rows={5} lead={lead} action={false} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
