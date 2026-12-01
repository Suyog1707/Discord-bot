/**
 * Waiting for the router's acknowledgement outcome.
 *
 * Time here is a fake clock that `sleep` advances, so a five-second timeout
 * costs nothing and no real timer is involved.
 */
import { DISCORD_ACK_OUTCOME, discordAckKey } from '@discord-music/shared';
import { describe, expect, it, vi } from 'vitest';

import type { Logger } from '../lib/logger.js';

import {
  DISCORD_ACK_POLL_MS,
  DISCORD_ACK_WAIT_MS,
  InteractionNotAcknowledgedError,
  waitForDiscordAck,
} from './discord-ack.js';
import { isDeadInteraction } from './interaction-response.js';

function fakeLogger(): Logger & { warn: ReturnType<typeof vi.fn> } {
  const logger = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    fatal: vi.fn(),
    trace: vi.fn(),
    child: vi.fn(() => logger),
  };
  return logger as unknown as Logger & { warn: ReturnType<typeof vi.fn> };
}

function harness(read: (call: number) => Promise<string | null>) {
  let clock = 1_000;
  let calls = 0;
  const get = vi.fn((_key: string) => read(calls++));
  const sleep = vi.fn((ms: number) => {
    clock += ms;
    return Promise.resolve();
  });
  // The wait racing a read: it only elapses if the read is still pending, so
  // it goes after everything already queued, and cancelling stops it.
  const cancelled = vi.fn();
  const timeout = vi.fn((ms: number) => {
    let cancel = false;
    const promise = new Promise<void>((resolve) => {
      setImmediate(() => {
        if (cancel) return;
        clock += ms;
        resolve();
      });
    });
    return {
      promise,
      cancel: () => {
        cancel = true;
        cancelled();
      },
    };
  });
  const polls = () => sleep.mock.calls.filter(([ms]) => ms === DISCORD_ACK_POLL_MS);
  return { get, sleep, timeout, cancelled, now: () => clock, polls };
}

describe('waitForDiscordAck', () => {
  it('resolves on the first read when the outcome is already ok', async () => {
    const deps = harness(() => Promise.resolve(DISCORD_ACK_OUTCOME.ok));

    await expect(waitForDiscordAck('int-1', deps, fakeLogger())).resolves.toBeUndefined();

    expect(deps.get).toHaveBeenCalledTimes(1);
    expect(deps.get).toHaveBeenCalledWith(discordAckKey('int-1'));
    expect(deps.polls()).toHaveLength(0);
    // The timer racing the read is cleared once the read wins.
    expect(deps.cancelled).toHaveBeenCalledTimes(1);
  });

  it('rejects as a dead interaction when Discord refused the acknowledgement', async () => {
    const deps = harness(() => Promise.resolve(DISCORD_ACK_OUTCOME.dead));

    const error = await waitForDiscordAck('int-1', deps, fakeLogger()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(InteractionNotAcknowledgedError);
    expect((error as InteractionNotAcknowledgedError).code).toBe(10062);
    expect(isDeadInteraction(error)).toBe(true);
  });

  it('keeps polling at the poll interval until the outcome appears', async () => {
    const deps = harness((call) => Promise.resolve(call < 3 ? null : DISCORD_ACK_OUTCOME.ok));

    await waitForDiscordAck('int-1', deps, fakeLogger());

    expect(deps.get).toHaveBeenCalledTimes(4);
    expect(deps.polls()).toHaveLength(3);
  });

  it('treats a failed read as no value and carries on', async () => {
    const deps = harness((call) =>
      call === 0
        ? Promise.reject(new Error('ECONNRESET'))
        : Promise.resolve(DISCORD_ACK_OUTCOME.ok),
    );

    await expect(waitForDiscordAck('int-1', deps, fakeLogger())).resolves.toBeUndefined();

    expect(deps.get).toHaveBeenCalledTimes(2);
  });

  it('gives up after the wait, logs a warning, and resolves', async () => {
    const deps = harness(() => Promise.resolve(null));
    const logger = fakeLogger();

    await expect(waitForDiscordAck('int-1', deps, logger)).resolves.toBeUndefined();

    expect(deps.polls()).toHaveLength(DISCORD_ACK_WAIT_MS / DISCORD_ACK_POLL_MS);
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith(
      expect.objectContaining({ interactionId: 'int-1' }),
      expect.any(String),
    );
  });

  it('answers anyway when the router could not tell whether Discord accepted it', async () => {
    const deps = harness(() => Promise.resolve(DISCORD_ACK_OUTCOME.unknown));
    const logger = fakeLogger();

    await expect(waitForDiscordAck('int-1', deps, logger)).resolves.toBeUndefined();

    expect(deps.get).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it('does not wait on a read that never returns past the cap', async () => {
    const deps = harness(() => new Promise<string | null>(() => undefined));
    const logger = fakeLogger();

    await expect(waitForDiscordAck('int-1', deps, logger)).resolves.toBeUndefined();

    expect(deps.now()).toBeGreaterThanOrEqual(1_000 + DISCORD_ACK_WAIT_MS);
    expect(logger.warn).toHaveBeenCalledTimes(1);
  });
});
