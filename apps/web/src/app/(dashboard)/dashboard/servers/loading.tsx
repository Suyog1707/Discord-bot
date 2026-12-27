import { PageHeaderSkeleton } from '@/components/dashboard/skeletons';
import { Skeleton } from '@/components/ui/skeleton';

/** Servers: header + the guild card grid. */
export default function ServersLoading() {
  return (
    <div className="flex flex-col gap-7">
      <PageHeaderSkeleton wide />
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
        {Array.from({ length: 6 }, (_, index) => (
          <div key={index} className="bg-card flex flex-col gap-5 rounded-xl p-5">
            <div className="flex items-center gap-3.5">
              <Skeleton className="size-13 shrink-0" />
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <Skeleton className="h-5 w-2/3" />
                <Skeleton className="h-5 w-20" />
              </div>
            </div>
            <Skeleton className="h-11 w-full" />
          </div>
        ))}
      </div>
    </div>
  );
}
