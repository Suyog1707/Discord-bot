// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({ getLogger: () => ({ warn: vi.fn() }) }));

const fetchMock = vi.fn<(url: string) => Promise<Response>>();
const answer = (status: number, body: unknown = {}) =>
  fetchMock.mockImplementation(() => Promise.resolve(Response.json(body, { status })));

let lookUp: (guildId: string) => Promise<unknown>;

beforeEach(async () => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetchMock);
  fetchMock.mockReset();
  // The pauses are kept in the module.
  vi.resetModules();
  const { fetchVoiceChannelId } = await import('./discord-api');
  lookUp = (guildId) => fetchVoiceChannelId('token', guildId, 'user');
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('fetchVoiceChannelId after a refusal', () => {
  it('asks nothing for a minute after a rejected token, then asks again', async () => {
    answer(401);
    await expect(lookUp('1')).resolves.toEqual({ kind: 'unknown' });
    await expect(lookUp('1')).resolves.toEqual({ kind: 'unknown' });
    await expect(lookUp('2')).resolves.toEqual({ kind: 'unknown' });
    expect(fetchMock).toHaveBeenCalledOnce();

    vi.advanceTimersByTime(60_000);
    answer(200, { channel_id: 'room' });
    await expect(lookUp('1')).resolves.toEqual({ kind: 'in-voice', voiceChannelId: 'room' });
  });

  it('pauses only the server that refused with a 403', async () => {
    answer(403);
    await lookUp('1');
    answer(200, { channel_id: 'room' });
    await expect(lookUp('1')).resolves.toEqual({ kind: 'unknown' });
    await expect(lookUp('2')).resolves.toEqual({ kind: 'in-voice', voiceChannelId: 'room' });
  });

  it('keeps asking after "not in voice" and other errors', async () => {
    answer(404);
    await expect(lookUp('1')).resolves.toEqual({ kind: 'not-in-voice' });
    answer(500);
    await lookUp('1');
    await lookUp('1');
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });
});
