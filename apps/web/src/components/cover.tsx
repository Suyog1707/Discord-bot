'use client';

import { Music2 } from 'lucide-react';
import Image from 'next/image';
import { useState } from 'react';

import { cn } from '@/lib/utils';

/**
 * Square cover art, with a quiet placeholder when there is none or it fails.
 *
 * `unoptimized` on purpose: artwork comes from whichever provider named the
 * track, and the optimizer throws while rendering for a host it does not know.
 */
export function Cover({ url, className }: { url: string | null; className?: string }) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  return (
    <span
      aria-hidden
      className={cn(
        'bg-secondary text-muted-foreground relative flex aspect-square size-12 shrink-0 items-center justify-center overflow-hidden rounded-md',
        className,
      )}
    >
      {url === null || url === failedUrl ? (
        <Music2 className="size-2/5 opacity-60" />
      ) : (
        <Image
          unoptimized
          width={48}
          height={48}
          src={url}
          alt=""
          className="size-full object-cover"
          onError={() => {
            setFailedUrl(url);
          }}
        />
      )}
    </span>
  );
}
