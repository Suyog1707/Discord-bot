/** Waiting out Spotify's rate limit, within the time the caller has. */

const MAX_RETRIES = 4;

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Retry-After is whole seconds; null when missing or not that. */
function retryAfterMs(response: Response): number | null {
  const header = response.headers.get('retry-after')?.trim() ?? '';
  return /^\d+$/u.test(header) ? Number(header) * 1000 : null;
}

/**
 * Send a Spotify request, waiting and sending again after a 429.
 *
 * @param send - Makes a new request each time, with its own timeout signal.
 * @param deadline - Epoch ms; no wait may end at or after it.
 * @returns The response. A 429 that cannot be waited out is returned too, so
 *   the caller reports it the way it reports any other failure.
 */
export async function fetchSpotify(
  send: () => Promise<Response>,
  deadline: number,
  sleep: (ms: number) => Promise<void> = pause,
): Promise<Response> {
  let response = await send();
  for (let retry = 0; retry < MAX_RETRIES && response.status === 429; retry += 1) {
    const wait = retryAfterMs(response) ?? 1000 * 2 ** retry;
    if (Date.now() + wait >= deadline) break;
    await sleep(wait);
    response = await send();
  }
  return response;
}
