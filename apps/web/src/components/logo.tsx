import { SITE } from '@/lib/site';
import { cn } from '@/lib/utils';

/** Four panels folding around a cube. The same drawing as `app/icon.svg`. */
const PANEL = 'M6 4H26L20 10H12Z';

/** The mark on its dark tile, identical in both themes. */
export function LogoMark({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 32 32" aria-hidden className={cn('size-8 shrink-0 rounded-lg', className)}>
      <path className="fill-[#161617]" d="M0 0H32V32H0Z" />
      <g className="fill-[#f4f3f1]">
        {[0, 90, 180, 270].map((angle) => (
          <path key={angle} d={PANEL} transform={`rotate(${String(angle)} 16 16)`} />
        ))}
        <path d="M13 13H19V19H13Z" />
      </g>
    </svg>
  );
}

export function Logo({ className }: { className?: string }) {
  return (
    <span className={cn('flex items-center gap-2.5 text-lg font-bold tracking-tight', className)}>
      <LogoMark />
      <span>{SITE.name}</span>
    </span>
  );
}
