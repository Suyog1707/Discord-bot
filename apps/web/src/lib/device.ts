/** "Chrome on Windows" from a user agent, so a session list can be recognised. */
const BROWSERS = [
  ['Edge', /Edg(?:e|A|iOS)?\//u],
  ['Opera', /OPR\//u],
  ['Firefox', /Firefox\/|FxiOS\//u],
  ['Chrome', /Chrome\/|CriOS\//u],
  ['Safari', /Safari\//u],
] as const;

const SYSTEMS = [
  ['iPhone', /iPhone/u],
  ['iPad', /iPad/u],
  ['Android', /Android/u],
  ['Windows', /Windows/u],
  ['macOS', /Mac OS X/u],
  ['Linux', /Linux/u],
] as const;

/** The browser and operating system a user agent names, `null` when it does not say. */
export function detectDevice(userAgent: string | null): {
  readonly browser: string | null;
  readonly system: string | null;
} {
  const find = (patterns: typeof BROWSERS | typeof SYSTEMS) =>
    patterns.find(([, pattern]) => pattern.test(userAgent ?? ''))?.[0] ?? null;
  return { browser: find(BROWSERS), system: find(SYSTEMS) };
}

export function describeDevice(userAgent: string | null): string {
  if (userAgent === null) return 'Unknown device';
  const { browser, system } = detectDevice(userAgent);
  if (browser === null) return system ?? userAgent;
  return system === null ? browser : `${browser} on ${system}`;
}
