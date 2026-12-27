import 'server-only';

/**
 * A short per-user cache for the listening lists, playlists and analytics.
 *
 * In-process is right here: one web server process answers all data, so there
 * is no second copy to disagree with and no network trip to save one. Edits
 * made through the dashboard clear the user's entries at once. Songs played or
 * added from Discord are written by the bot, which cannot reach this cache, so
 * they can appear up to 45 seconds late.
 *
 * Playlists and the Spotify playlist list are cached too, so songs changed from
 * Discord can show up to 45 seconds late.
 *
 * Live rooms, sessions, the profile, the Spotify status and the last viewed
 * server are not cached: they must be current, or the bot changes them while the
 * user watches.
 */
export const USER_CACHE_TTL_MS = 45_000;
export const USER_CACHE_MAX_USERS = 200;
export const USER_CACHE_MAX_ENTRIES = 30;

interface Entry {
  readonly value: Promise<unknown>;
  readonly expires: number;
}

/** The user is its own level, so no key can ever reach another user's entries. */
const users = new Map<string, Map<string, Entry>>();

let lastSweep = 0;

/**
 * Drop what has expired, for every user, at most once per time to live. Done
 * while adding, so no timer keeps the process alive; the two maximums bound it.
 */
function sweep(now: number): void {
  if (now - lastSweep < USER_CACHE_TTL_MS) return;
  lastSweep = now;
  for (const [userId, entries] of users) {
    for (const [key, entry] of entries) if (entry.expires <= now) entries.delete(key);
    if (entries.size === 0) users.delete(userId);
  }
}

/** How many answers are held, over all users. */
export function userCacheSize(): number {
  let size = 0;
  for (const entries of users.values()) size += entries.size;
  return size;
}

/** Make room for one more `key`, dropping the oldest. */
function makeRoom<T>(map: Map<string, T>, key: string, max: number): void {
  map.delete(key);
  for (const oldest of map.keys()) {
    if (map.size < max) break;
    map.delete(oldest);
  }
}

/**
 * The cached answer for this user and key, or `load()`. Callers that arrive
 * while it loads share it; a failure is forgotten. `key` must name everything
 * the answer depends on besides the user.
 */
export function cachedForUser<T>(userId: string, key: string, load: () => Promise<T>): Promise<T> {
  const hit = users.get(userId)?.get(key);
  if (hit !== undefined && hit.expires > Date.now()) return hit.value as Promise<T>;

  sweep(Date.now());
  let entries = users.get(userId);
  if (entries === undefined) {
    entries = new Map();
    makeRoom(users, userId, USER_CACHE_MAX_USERS);
    users.set(userId, entries);
  }

  const value = load();
  makeRoom(entries, key, USER_CACHE_MAX_ENTRIES);
  entries.set(key, { value, expires: Date.now() + USER_CACHE_TTL_MS });
  // A clear drops the whole map, so a load from before it is never read again.
  const own = entries;
  value.catch(() => {
    if (own.get(key)?.value === value) own.delete(key);
  });
  return value;
}

/** Forget everything cached for this user. Call after a write has settled. */
export function clearUserCache(userId: string): void {
  users.delete(userId);
}
