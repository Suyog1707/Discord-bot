import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

/** Title, one line of help, and optional actions: the top of every page. */
export function PageHeader({
  title,
  description,
  children,
}: {
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <header className="flex flex-wrap items-end justify-between gap-x-6 gap-y-4">
      <div className="min-w-0">
        <h1 className="break-words text-3xl font-semibold tracking-tight">{title}</h1>
        {description !== undefined && (
          <p className="text-muted-foreground mt-2 max-w-[66ch]">{description}</p>
        )}
      </div>
      {children}
    </header>
  );
}

export function EmptyState({
  icon: Icon,
  title,
  children,
}: {
  icon: LucideIcon;
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="bg-card flex flex-col items-start gap-2 rounded-xl px-6 py-9">
      <Icon aria-hidden className="text-song mb-1 size-8" strokeWidth={1.75} />
      <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
      <p className="text-muted-foreground max-w-[60ch]">{children}</p>
    </div>
  );
}

/** A slash command inside a sentence. */
export function Command({ children }: { children: string }) {
  return (
    <code className="bg-secondary text-foreground whitespace-nowrap rounded-md px-1.5 py-0.5 font-mono text-[0.9em]">
      {children}
    </code>
  );
}
