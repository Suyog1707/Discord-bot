/**
 * JSON that keeps `Date` values, for page data crossing from the backend to
 * the website. Pages call date methods on what the services return, and plain
 * JSON would hand them strings.
 */
const DATE_KEY = '$date';

export function encodeData(value: unknown): string {
  return JSON.stringify(value, function (this: unknown, key: string, current: unknown) {
    // `Date.toJSON` has already run on `current`; the original is on `this`.
    const original = (this as Record<string, unknown>)[key];
    return original instanceof Date ? { [DATE_KEY]: original.toISOString() } : current;
  });
}

export function decodeData(text: string): unknown {
  return JSON.parse(text, (_key, current: unknown) => {
    if (typeof current !== 'object' || current === null) return current;
    const keys = Object.keys(current);
    const iso = (current as Record<string, unknown>)[DATE_KEY];
    return keys.length === 1 && typeof iso === 'string' ? new Date(iso) : current;
  });
}
