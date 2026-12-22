import { CoverGridSkeleton, PageHeaderSkeleton } from '@/components/dashboard/skeletons';

/** Playlists: header + playlist covers. */
export default function PlaylistsLoading() {
  return (
    <div className="flex flex-col gap-6">
      <PageHeaderSkeleton wide />
      <CoverGridSkeleton />
    </div>
  );
}
