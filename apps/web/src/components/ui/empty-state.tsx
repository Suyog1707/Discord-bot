import type { LucideIcon } from 'lucide-react';
import type { ReactNode } from 'react';

export function EmptyState({
  icon: Icon,
  title,
  children,
  action,
}: {
  icon: LucideIcon;
  title: string;
  children?: ReactNode;
  action?: ReactNode;
}) {
  return (
    <div className="bg-card flex flex-col items-start gap-2 rounded-xl px-6 py-8">
      <Icon aria-hidden className="text-muted-foreground mb-1 size-8" strokeWidth={1.75} />
      <h2 className="text-lg font-semibold tracking-tight">{title}</h2>
      {children !== undefined && (
        <div className="text-muted-foreground max-w-[60ch]">{children}</div>
      )}
      {action !== undefined && <div className="mt-2">{action}</div>}
    </div>
  );
}
