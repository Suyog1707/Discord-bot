'use client';

import Image from 'next/image';
import { useState, type ReactNode } from 'react';

import { coverSources, type CoverSize } from './cover-sources';

import { cn } from '@/lib/utils';

const PIXELS: Record<CoverSize, number> = { small: 64, medium: 300 };

/**
 * Square cover art. A picture that fails gives way to the next source, then to
 * `fallback`, which replaces the whole square, or else the placeholder.
 *
 * `unoptimized` on purpose: artwork comes from whichever provider named the
 * track, and the optimizer throws while rendering for a host it does not know.
 */
export function Cover({
  url,
  uri,
  size = 'medium',
  className,
  fallback,
}: {
  url: string | null;
  uri?: string | null | undefined;
  size?: CoverSize | undefined;
  className?: string | undefined;
  fallback?: ReactNode;
}) {
  const sources = coverSources({ url, uri, size });
  const key = sources.join('\n');
  const [failed, setFailed] = useState({ key, count: 0 });
  // Reset while rendering, so a new song never shows the last one's failures.
  if (failed.key !== key) setFailed({ key, count: 0 });
  const count = failed.key === key ? failed.count : 0;
  const source = sources[count];
  if (source === undefined && fallback !== undefined) return fallback;

  return (
    <span
      aria-hidden
      className={cn(
        'bg-secondary text-muted-foreground relative flex aspect-square size-12 shrink-0 items-center justify-center overflow-hidden rounded-md',
        className,
      )}
    >
      {source === undefined ? (
        <Vinyl />
      ) : (
        <Image
          // A fresh element per source, so a late error cannot skip the next one.
          key={source}
          unoptimized
          loading="lazy"
          width={PIXELS[size]}
          height={PIXELS[size]}
          src={source}
          alt=""
          className="size-full object-cover"
          onError={() => {
            setFailed({ key, count: count + 1 });
          }}
        />
      )}
    </span>
  );
}

/** A record, for songs without a picture. */
function Vinyl() {
  return (
    <svg data-slot="cover-placeholder" viewBox="0 0 32 32" className="size-full">
      <circle cx="16" cy="16" r="12" className="fill-current opacity-50" />
      <g className="stroke-background fill-none opacity-60" strokeWidth="0.6">
        <circle cx="16" cy="16" r="9.5" />
        <circle cx="16" cy="16" r="7.25" />
      </g>
      <circle cx="16" cy="16" r="4.5" className="fill-background" />
      <circle cx="16" cy="16" r="1.25" className="fill-current" />
    </svg>
  );
}
