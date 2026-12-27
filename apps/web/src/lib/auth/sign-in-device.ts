/**
 * What to remember about the device and place a session was started from. The IP
 * address is deliberately not kept. Also imported by the edge middleware.
 */

/** Our own headers, and the Vercel ones the middleware fills them from. */
export const VISITOR_HEADERS = [
  { header: 'x-visitor-city', source: 'x-vercel-ip-city' },
  { header: 'x-visitor-country', source: 'x-vercel-ip-country' },
] as const;

const MAX_USER_AGENT = 512;
const MAX_CITY = 100;
/** Letters of any script and ordinary place-name punctuation; no control or bidi characters. */
const CITY_PATTERN = /^[\p{L}\p{M}\p{N} .,'’\-()/]+$/u;
const COUNTRY_PATTERN = /^[A-Z]{2}$/u;

export interface SignInDevice {
  readonly userAgent: string | null;
  readonly location: string | null;
}

/** Vercel sends the city percent-encoded. */
function readCity(raw: string | null): string | null {
  if (raw === null) return null;
  let city: string;
  try {
    city = decodeURIComponent(raw).normalize('NFC').trim();
  } catch {
    return null;
  }
  return city.length <= MAX_CITY && CITY_PATTERN.test(city) ? city : null;
}

export function signInDevice(headers: Headers): SignInDevice {
  const [city, country] = VISITOR_HEADERS.map(({ header }) => headers.get(header));
  const place = [
    readCity(city ?? null),
    COUNTRY_PATTERN.test(country ?? '') ? country : null,
  ].filter(Boolean);
  const userAgent = headers.get('user-agent')?.trim().slice(0, MAX_USER_AGENT);
  return {
    userAgent: userAgent === undefined || userAgent === '' ? null : userAgent,
    location: place.length === 0 ? null : place.join(', '),
  };
}
