import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { fetchSpotify } from './retry.js';

const limited = (retryAfter?: string): Response =>
  new Response(null, {
    status: 429,
    headers: retryAfter === undefined ? {} : { 'retry-after': retryAfter },
  });
const ok = (): Response => new Response(null, { status: 200 });

/** Answers in turn, repeating the last. */
function sender(...responses: Response[]) {
  let call = 0;
  return vi.fn(() => Promise.resolve(responses[Math.min(call++, responses.length - 1)]!));
}

/** Moves the fake clock instead of waiting. */
const sleeper = () =>
  vi.fn((ms: number) => {
    vi.setSystemTime(Date.now() + ms);
    return Promise.resolve();
  });

describe('fetchSpotify', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for Retry-After, then sends again', async () => {
    const send = sender(limited('3'), ok());
    const sleep = sleeper();
    const response = await fetchSpotify(send, 60_000, sleep);
    expect(response.status).toBe(200);
    expect(sleep.mock.calls).toEqual([[3000]]);
    expect(send).toHaveBeenCalledTimes(2);
  });

  it('backs off without a usable header, at most four times', async () => {
    const send = sender(limited(), limited('soon'), limited(''), limited());
    const sleep = sleeper();
    const response = await fetchSpotify(send, 60_000, sleep);
    expect(response.status).toBe(429);
    expect(sleep.mock.calls).toEqual([[1000], [2000], [4000], [8000]]);
    expect(send).toHaveBeenCalledTimes(5);
  });

  it('returns the 429 when the wait would not end before the deadline', async () => {
    const sleep = sleeper();
    const response = await fetchSpotify(sender(limited('10')), 10_000, sleep);
    expect(response.status).toBe(429);
    expect(sleep).not.toHaveBeenCalled();
  });

  it('counts earlier waits against the deadline', async () => {
    const send = sender(limited('4'));
    const sleep = sleeper();
    await fetchSpotify(send, 10_000, sleep);
    expect(sleep.mock.calls).toEqual([[4000], [4000]]);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('retries no other status', async () => {
    for (const status of [401, 500, 503]) {
      const send = sender(new Response(null, { status }));
      const response = await fetchSpotify(send, 60_000, sleeper());
      expect(response.status).toBe(status);
      expect(send).toHaveBeenCalledTimes(1);
    }
  });
});
