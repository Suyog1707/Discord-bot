/**
 * Recovery for a page that was open while a new version was published.
 *
 * Its code cannot read what the new server sends (missing modules or chunks),
 * so the next save or link crashes it. Loading the page again brings the new
 * code. An error with a digest came from the server, where this does not help.
 */
const KEY = 'tesseract:reloaded-at';
/** A second crash within this time is a real error and must be shown. */
const QUIET_MS = 60_000;

export function shouldReload(error: { digest?: string }, now: number = Date.now()): boolean {
  if (typeof window === 'undefined' || error.digest !== undefined) return false;
  try {
    const last = Number(window.sessionStorage.getItem(KEY) ?? 0);
    return now - last > QUIET_MS;
  } catch {
    // Without storage a reload could repeat forever.
    return false;
  }
}

/** False when it could not reload, so the error has to be shown after all. */
export function reloadPage(now: number = Date.now()): boolean {
  try {
    window.sessionStorage.setItem(KEY, String(now));
  } catch {
    return false;
  }
  window.location.reload();
  return true;
}
