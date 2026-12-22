import { Server } from 'lucide-react';
import Image from 'next/image';

export function ServerIcon({ icon }: { icon: string | null }) {
  return icon !== null ? (
    <Image src={icon} alt="" width={52} height={52} className="size-13 shrink-0 rounded-lg" />
  ) : (
    <span className="bg-secondary size-13 flex shrink-0 items-center justify-center rounded-lg">
      <Server aria-hidden className="text-muted-foreground size-5" />
    </span>
  );
}
