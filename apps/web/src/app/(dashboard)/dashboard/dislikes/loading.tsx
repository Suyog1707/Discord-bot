import { PageHeaderSkeleton } from '@/components/dashboard/skeletons';
import { Skeleton } from '@/components/ui/skeleton';
import { TrackListSkeleton } from '@/components/ui/track-row';

/** Disliked: header, toolbar, count line and song rows. */
export default function DislikedLoading() {
  return (
    <div className="flex flex-col gap-7">
      <PageHeaderSkeleton wide />
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap gap-2">
          <Skeleton className="h-11 min-w-56 flex-1" />
          <Skeleton className="h-11 w-full sm:w-48" />
        </div>
        <div className="flex min-h-11 items-center">
          <Skeleton className="h-5 w-32" />
        </div>
        <div className="-mx-2">
          <TrackListSkeleton rows={8} lead="checkbox" />
        </div>
      </div>
    </div>
  );
}
