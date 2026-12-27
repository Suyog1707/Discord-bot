import { CoverGridSkeleton, PageHeaderSkeleton } from '@/components/dashboard/skeletons';
import { Skeleton } from '@/components/ui/skeleton';

/** Playlists: header with its buttons, toolbar and playlist covers. */
export default function PlaylistsLoading() {
  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
        <PageHeaderSkeleton wide />
        <div className="flex gap-2">
          <Skeleton className="h-11 w-36" />
          <Skeleton className="h-11 w-36" />
        </div>
      </div>
      <div className="flex flex-col gap-6">
        <div className="flex flex-wrap gap-2">
          <Skeleton className="h-11 min-w-56 flex-1" />
          <Skeleton className="h-11 w-full sm:w-52" />
        </div>
        <CoverGridSkeleton />
      </div>
    </div>
  );
}
