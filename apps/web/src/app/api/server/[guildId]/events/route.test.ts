// @vitest-environment node
/** An open stream keeps proving it is allowed, and releases what it holds. */
import { ForbiddenError, NotFoundError, UnauthenticatedError } from '@discord-music/shared';
import { encodePlayerEvent, PLAYER_EVENT_CHANNEL, UpstreamError } from '@discord-music/shared';
import { NextRequest } from 'next/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const GUILD = '300000000000000000';
const ROOM = '400000000000000001';

const mocks = vi.hoisted(() => ({
  managed: vi.fn(),
  session: vi.fn(),
  connect: vi.fn(),
  subscribe: vi.fn(),
  disconnect: vi.fn(),
  logger: { warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() },
  onMessage: null as ((channel: string, raw: string) => void) | null,
}));

vi.mock('@/lib/auth/session', () => ({ requireUser: () => Promise.resolve({ id: 'user' }) }));
vi.mock('@/lib/authz', () => ({ requireManagedGuild: mocks.managed }));
vi.mock('@/lib/db', () => ({ getDb: () => ({ session: { findUnique: mocks.session } }) }));
vi.mock('@/lib/env', () => ({ getEnv: () => ({ REDIS_URL: 'redis://test' }) }));
vi.mock('@/lib/redis', () => ({ getRedis: () => ({ get: () => Promise.resolve(null) }) }));
vi.mock('@/lib/logger', () => ({
  getLogger: () => ({ ...mocks.logger, child: () => mocks.logger }),
}));
vi.mock('@discord-music/shared/redis', () => ({
  createRedisClient: () => ({
    connect: mocks.connect,
    subscribe: mocks.subscribe,
    disconnect: mocks.disconnect,
    on: (_event: string, listener: (channel: string, raw: string) => void) => {
      mocks.onMessage = listener;
    },
  }),
}));

const { GET } = await import('./route');

const MINUTE = 60_000;
const event = encodePlayerEvent({
  type: 'QUEUE_UPDATE',
  guildId: GUILD,
  voiceChannelId: ROOM,
  sentAt: 0,
  state: null,
});

async function open(signal?: AbortSignal) {
  const response = await GET(
    new NextRequest(`http://test.local/api?room=${ROOM}`, {
      headers: { cookie: 'authjs.session-token=token-1' },
      ...(signal === undefined ? {} : { signal }),
    }),
    { params: Promise.resolve({ guildId: GUILD }) },
  );
  expect(response.status).toBe(200);
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('no body');
  return reader;
}

/** Everything the stream has to say until it ends. */
async function drain(reader: Awaited<ReturnType<typeof open>>): Promise<string> {
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return text;
    text += new TextDecoder().decode(value);
  }
}

beforeEach(() => {
  vi.useFakeTimers();
  mocks.onMessage = null;
  mocks.managed.mockReset().mockResolvedValue({});
  mocks.session
    .mockReset()
    .mockImplementation(() =>
      Promise.resolve({ userId: 'user', expires: new Date(Date.now() + 60 * MINUTE) }),
    );
  mocks.connect.mockReset().mockResolvedValue(undefined);
  mocks.subscribe.mockReset().mockResolvedValue(1);
  mocks.disconnect.mockReset();
  mocks.logger.warn.mockReset();
});
afterEach(() => {
  vi.useRealTimers();
});

/** The stream is over: nothing held, nothing sent afterwards. */
async function expectClosed(reader: Awaited<ReturnType<typeof open>>): Promise<void> {
  expect(mocks.disconnect).toHaveBeenCalledTimes(1);
  expect(vi.getTimerCount()).toBe(0);
  mocks.onMessage?.(PLAYER_EVENT_CHANNEL, event);
  expect(await drain(reader)).not.toContain('QUEUE_UPDATE');
}

describe('GET /api/server/:guildId/events', () => {
  it('stays open and relays while still allowed', async () => {
    const reader = await open();
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(mocks.managed).toHaveBeenCalledTimes(4);
    expect(mocks.session).toHaveBeenCalledWith({
      where: { sessionToken: 'token-1' },
      select: { userId: true, expires: true },
    });
    expect(mocks.disconnect).not.toHaveBeenCalled();
    await reader.cancel();
    expect(mocks.disconnect).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ['the permission is gone', new ForbiddenError('no')],
    ['the bot has left', new NotFoundError('gone')],
    ['Discord no longer accepts the user', new UnauthenticatedError()],
  ])('closes when %s', async (_name, error) => {
    const reader = await open();
    mocks.managed.mockRejectedValue(error);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await expectClosed(reader);
  });

  it.each([
    ['signed out', null],
    ['expired', { userId: 'user', expires: new Date(0) }],
    ['another user’s', { userId: 'other', expires: new Date(8e15) }],
  ])('closes when the session is %s', async (_name, session) => {
    const reader = await open();
    mocks.session.mockResolvedValue(session);
    await vi.advanceTimersByTimeAsync(MINUTE);
    await expectClosed(reader);
    expect(mocks.managed).toHaveBeenCalledTimes(1);
  });

  it('keeps the stream through an outage and tries again', async () => {
    const reader = await open();
    mocks.managed.mockRejectedValueOnce(new UpstreamError('down'));
    mocks.session.mockRejectedValueOnce(new Error('database down'));
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(mocks.disconnect).not.toHaveBeenCalled();

    mocks.managed.mockRejectedValue(new ForbiddenError('no'));
    await vi.advanceTimersByTimeAsync(MINUTE);
    await expectClosed(reader);
  });

  it('runs one check at a time, and moves on from a hung one', async () => {
    const reader = await open();
    mocks.session.mockReturnValueOnce(new Promise(() => undefined));
    await vi.advanceTimersByTimeAsync(MINUTE + 9_000);
    expect(mocks.session).toHaveBeenCalledTimes(1);
    // The heartbeat, the check interval and the hung check's time limit.
    expect(vi.getTimerCount()).toBe(3);

    await vi.advanceTimersByTimeAsync(1_000);
    expect(vi.getTimerCount()).toBe(2);
    expect(mocks.logger.warn).toHaveBeenCalledWith('SSE access check timed out');
    expect(mocks.disconnect).not.toHaveBeenCalled();

    mocks.managed.mockRejectedValue(new ForbiddenError('no'));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(mocks.session).toHaveBeenCalledTimes(2);
    await expectClosed(reader);
  });

  it.each([
    ['closes on a late answer that access is gone', new ForbiddenError('no'), 1],
    ['ignores a late failure', new UpstreamError('down'), 0],
  ])('%s', async (_name, error, closes) => {
    const reader = await open();
    let fail: (reason: Error) => void = () => undefined;
    mocks.session.mockReturnValueOnce(
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
    );
    await vi.advanceTimersByTimeAsync(MINUTE + 10_000);
    fail(error);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.disconnect).toHaveBeenCalledTimes(closes);
    await reader.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears the time limit of a check still running when the stream closes', async () => {
    const reader = await open();
    mocks.session.mockReturnValue(new Promise(() => undefined));
    await vi.advanceTimersByTimeAsync(MINUTE);
    await reader.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('connects nothing for a client that has already left', async () => {
    const reader = await open(AbortSignal.abort());
    expect(await drain(reader)).toBe('');
    expect(mocks.connect).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['connect', 'subscribe'] as const)(
    'leaks nothing when the client leaves during %s',
    async (step) => {
      let finish: () => void = () => undefined;
      mocks[step].mockReturnValue(
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
      );
      const abort = new AbortController();
      const reader = await open(abort.signal);
      abort.abort();
      finish();
      await vi.advanceTimersByTimeAsync(0);

      expect(mocks.disconnect).toHaveBeenCalled();
      expect(mocks.subscribe).toHaveBeenCalledTimes(step === 'connect' ? 0 : 1);
      expect(mocks.onMessage).toBeNull();
      expect(vi.getTimerCount()).toBe(0);
      expect(await drain(reader)).toBe('');
    },
  );
});
