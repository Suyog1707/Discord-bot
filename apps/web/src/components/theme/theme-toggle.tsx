'use client';

import { Moon, Sun } from 'lucide-react';
import { useSyncExternalStore } from 'react';

import { Button } from '@/components/ui/button';
import { getTheme, setTheme, subscribeTheme, type Theme } from '@/lib/theme';
import { cn } from '@/lib/utils';

/** The server always renders dark; the saved choice is read after hydration. */
function useTheme(): Theme {
  return useSyncExternalStore(subscribeTheme, getTheme, () => 'dark');
}

/** One-tap switch, for the sidebar and the home page. */
export function ThemeToggle({ className }: { className?: string }) {
  const next = useTheme() === 'dark' ? 'light' : 'dark';
  const label = `Switch to ${next} theme`;
  return (
    <Button
      type="button"
      size="icon"
      variant="ghost"
      className={className}
      aria-label={label}
      title={label}
      onClick={() => {
        setTheme(next);
      }}
    >
      {next === 'light' ? <Sun aria-hidden /> : <Moon aria-hidden />}
    </Button>
  );
}

const OPTIONS = [
  { value: 'dark', label: 'Dark', icon: Moon },
  { value: 'light', label: 'Light', icon: Sun },
] as const;

/** Both options spelled out, for the settings page. */
export function ThemePicker() {
  const theme = useTheme();
  return (
    <div role="group" aria-label="Theme" className="bg-secondary flex w-fit gap-1 rounded-xl p-1">
      {OPTIONS.map(({ value, label, icon: Icon }) => (
        <button
          key={value}
          type="button"
          aria-pressed={theme === value}
          onClick={() => {
            setTheme(value);
          }}
          className={cn(
            'flex h-11 items-center gap-2 rounded-lg px-4 text-sm font-semibold transition-colors',
            theme === value
              ? 'bg-primary text-primary-foreground'
              : 'text-muted-foreground hover:text-foreground',
          )}
        >
          <Icon aria-hidden className="size-4" />
          {label}
        </button>
      ))}
    </div>
  );
}
