/**
 * Light and dark theme.
 *
 * The choice is one class on `<html>` plus one localStorage entry. It is kept
 * out of cookies on purpose: reading a cookie in the root layout would make
 * every page dynamic just to pick a colour.
 */
export type Theme = 'dark' | 'light';

const STORAGE_KEY = 'theme';

/** Browser chrome colour per theme; matches `--background` in globals.css. */
export const THEME_COLORS: Readonly<Record<Theme, string>> = {
  dark: '#111113',
  light: '#f5f5f6',
};

/** Runs before first paint, so a saved light theme never flashes dark. */
export const THEME_INIT_SCRIPT = `try{if(localStorage.getItem('${STORAGE_KEY}')==='light')document.documentElement.classList.remove('dark')}catch{}`;

const listeners = new Set<() => void>();

function syncBrowserChrome(theme: Theme): void {
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', THEME_COLORS[theme]);
}

export function getTheme(): Theme {
  return document.documentElement.classList.contains('dark') ? 'dark' : 'light';
}

export function setTheme(theme: Theme): void {
  document.documentElement.classList.toggle('dark', theme === 'dark');
  try {
    localStorage.setItem(STORAGE_KEY, theme);
  } catch {
    // Private mode can refuse storage; the choice still holds for this page.
  }
  syncBrowserChrome(theme);
  for (const listener of listeners) listener();
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  syncBrowserChrome(getTheme());
  // Another tab changed it: follow along.
  const onStorage = (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY) return;
    const theme: Theme = event.newValue === 'light' ? 'light' : 'dark';
    document.documentElement.classList.toggle('dark', theme === 'dark');
    syncBrowserChrome(theme);
    listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}
