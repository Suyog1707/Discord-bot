/**
 * Which way the subscriber rehydrates a routed command.
 *
 * `respondBy` alone means the router sent nothing and the bot owns the initial
 * response; `ackPending` (alone, or together with `respondBy`) means the router
 * deferred and the bot waits for the outcome, as it always has.
 */
import { encodeInteractionEnvelope, INTERACTION_TYPE } from '@discord-music/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { BotClient } from './bot-client.js';

const mocks = vi.hoisted(() => ({
  waitForDiscordAck: vi.fn(() => Promise.resolve()),
  rehydrate: vi.fn(),
  dispatch: vi.fn(() => Promise.resolve()),
  popped: [] as string[],
}));

vi.mock('./discord-ack.js', () => ({ waitForDiscordAck: mocks.waitForDiscordAck }));
vi.mock('./interaction-rehydrate.js', () => ({
  rehydrateChatInputInteraction: mocks.rehydrate,
  rehydrateComponentInteraction: vi.fn(),
}));
vi.mock('./dispatch-command.js', () => ({ dispatchChatInputCommand: mocks.dispatch }));
vi.mock('@discord-music/shared/redis', async (importOriginal) => {
  const original = await importOriginal<Record<string, unknown>>();
  return {
    ...original,
    closeRedis: vi.fn(() => Promise.resolve()),
    createRedisClient: () => ({
      connect: () => Promise.resolve(),
      brpop: () => {
        const next = mocks.popped.shift();
        return next === undefined
          ? new Promise<never>(() => undefined)
          : Promise.resolve(['queue', next]);
      },
    }),
  };
});

const { InteractionSubscriber } = await import('./interaction-subscriber.js');

const GUILD = '111111111111111111';

function envelope(extra: Record<string, unknown>): string {
  return encodeInteractionEnvelope({
    payload: {
      id: 'int-sub',
      application_id: '2',
      token: 't',
      type: INTERACTION_TYPE.command,
      guild_id: GUILD,
    },
    deferral: 'ephemeral',
    voiceChannelId: null,
    routedAt: Date.now(),
    ...extra,
  });
}

async function run(extra: Record<string, unknown>): Promise<void> {
  mocks.popped.push(envelope(extra));
  const client = {
    identity: { label: 'player-2' },
    guilds: { cache: new Map([[GUILD, {}]]) },
    isReady: () => true,
  } as unknown as BotClient;
  const writer = {
    set: vi.fn(() => Promise.resolve('OK')),
    get: vi.fn(() => Promise.resolve(null)),
  };
  const subscriber = new InteractionSubscriber('redis://x', writer as never, client);
  await subscriber.start();
  await vi.waitFor(() => {
    expect(mocks.dispatch).toHaveBeenCalledTimes(1);
  });
  await subscriber.stop();
}

beforeEach(() => {
  mocks.popped.length = 0;
  mocks.waitForDiscordAck.mockClear();
  mocks.dispatch.mockClear();
  mocks.rehydrate.mockReset();
  mocks.rehydrate.mockReturnValue({ member: null });
});

describe('InteractionSubscriber', () => {
  it('respondBy alone: rehydrates in immediate mode and waits for no acknowledgement', async () => {
    const respondBy = Date.now() + 2_000;
    await run({ respondBy });

    expect(mocks.waitForDiscordAck).not.toHaveBeenCalled();
    const args = mocks.rehydrate.mock.calls[0] as unknown[];
    expect(args[3]).toBeUndefined();
    expect(args[4]).toMatchObject({ respondBy });
  });

  it('respondBy together with ackPending: takes the old deferred path', async () => {
    await run({ respondBy: Date.now() + 2_000, ackPending: true });

    expect(mocks.waitForDiscordAck).toHaveBeenCalledTimes(1);
    const args = mocks.rehydrate.mock.calls[0] as unknown[];
    expect(args[3]).toBeInstanceOf(Promise);
    expect(args[4]).toBeUndefined();
  });

  it('neither: rehydrates deferred, as today', async () => {
    await run({});

    expect(mocks.waitForDiscordAck).not.toHaveBeenCalled();
    const args = mocks.rehydrate.mock.calls[0] as unknown[];
    expect(args[3]).toBeUndefined();
    expect(args[4]).toBeUndefined();
  });
});
