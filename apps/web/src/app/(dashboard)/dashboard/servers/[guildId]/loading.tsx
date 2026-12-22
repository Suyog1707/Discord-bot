import { HeroSkeleton, ListSkeleton, PageHeaderSkeleton } from '@/components/dashboard/skeletons';

/** Server detail: guild header + live player + queue. */
export default function ServerDetailLoading() {
  return (
    <div className="flex flex-col gap-8">
      <PageHeaderSkeleton />
      <HeroSkeleton />
      <ListSkeleton rows={6} />
    </div>
  );
}
