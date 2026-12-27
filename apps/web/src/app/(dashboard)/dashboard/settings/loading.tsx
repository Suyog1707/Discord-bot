import { Card, CardContent, CardHeader } from '@/components/ui/card';
import { Skeleton } from '@/components/ui/skeleton';

/** One card with its heading; the children stand in for the body. */
function CardSkeleton({ children }: { children: React.ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <Skeleton className="h-5 w-32" />
        <Skeleton className="h-5 w-2/3" />
      </CardHeader>
      <CardContent className="flex flex-col gap-5">{children}</CardContent>
    </Card>
  );
}

/** Settings: profile and Spotify beside theme and sessions, one column below 1024px. */
export default function SettingsLoading() {
  return (
    <div className="flex flex-col gap-7">
      <div className="flex flex-col gap-4">
        <div className="flex flex-col gap-2">
          <Skeleton className="h-9 w-64 max-w-full" />
          <Skeleton className="h-12 w-full max-w-md sm:h-6" />
        </div>
        {/* Sign out, shown only without a sidebar. */}
        <Skeleton className="h-11 w-28 sm:hidden" />
      </div>
      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-6">
          <CardSkeleton>
            {/* The same grid as the profile, so it breaks where the fields do. */}
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(11.5rem,100%),1fr))] gap-4">
              {['username', 'id', 'email', 'since'].map((field) => (
                <div
                  key={field}
                  className={field === 'email' ? 'col-span-full min-w-0' : 'min-w-0'}
                >
                  <Skeleton className="h-5 w-24" />
                  <Skeleton className="mt-1 h-5 w-40 max-w-full" />
                </div>
              ))}
            </div>
          </CardSkeleton>
          <CardSkeleton>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <Skeleton className="h-11 w-48 max-w-full" />
              <Skeleton className="h-11 w-28" />
            </div>
            {/* The autoplay switch and its long help text. */}
            <div className="flex items-start gap-3.5">
              <Skeleton className="h-6 w-11 shrink-0" />
              <Skeleton className="h-48 flex-1 sm:h-24 lg:h-36" />
            </div>
          </CardSkeleton>
        </div>
        <div className="flex min-w-0 flex-col gap-6">
          <CardSkeleton>
            <Skeleton className="h-13 w-48" />
          </CardSkeleton>
          <CardSkeleton>
            {['first', 'second', 'third'].map((row) => (
              <Skeleton key={row} className="h-11 w-full" />
            ))}
          </CardSkeleton>
        </div>
      </div>
    </div>
  );
}
