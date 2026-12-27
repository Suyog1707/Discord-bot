import { PageHeaderSkeleton } from '@/components/dashboard/skeletons';
import { Skeleton } from '@/components/ui/skeleton';
import { TrackListSkeleton } from '@/components/ui/track-row';

/** Overview: header, playing now, totals, servers, recent songs and playlists. */
export default function DashboardOverviewLoading() {
  return (
    <div className="flex flex-col gap-9">
      <PageHeaderSkeleton />
      <Skeleton className="h-36 w-full rounded-xl sm:h-60 lg:w-3/5" />
      <div className="flex gap-14">
        <Skeleton className="h-16 w-28" />
        <Skeleton className="h-16 w-28" />
      </div>
      <div className="flex flex-col gap-3">
        <Skeleton className="h-6 w-32" />
        <div className="flex gap-2">
          <Skeleton className="h-11 w-32 rounded-lg" />
          <Skeleton className="h-11 w-32 rounded-lg" />
        </div>
      </div>
      <div className="flex flex-col gap-2">
        <Skeleton className="h-6 w-40" />
        <div className="-mx-2">
          <TrackListSkeleton rows={6} action={false} />
        </div>
      </div>
      <div className="flex flex-col gap-2">
        <Skeleton className="h-6 w-36" />
        <div className="cover-grid">
          {[0, 1, 2, 3].map((playlist) => (
            <div key={playlist} className="flex flex-col gap-2">
              <Skeleton className="aspect-square w-full rounded-lg" />
              <Skeleton className="h-4 w-2/3" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
