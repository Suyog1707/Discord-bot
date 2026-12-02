/**
 * Running one command: the two modes, and the metric both report.
 *
 * `firstResponseMs` is when the first content-bearing response to Discord
 * completed, measured from the interaction's creation — the number that says
 * whether an immediate command actually answered sooner.
 */
import type { ChatInputCommandInteraction } from 'discord.js';
import { MessageFlags } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Logger } from '../lib/logger.js';

import type { BotClient } from './bot-client.js';
import { dispatchChatInputCommand } from './dispatch-command.js';
import { installImmediateGate } from './immediate-response.js';

vi.mock('./guards.js', () => ({ runGuards: vi.fn() }));
const { runGuards } = await import('./guards.js');

const NOW = 1_800_000_000_000;

function logger(): Logger & { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> } {
  const log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => log),
  };
  return log as never;
}

let counter = 0;

function fakeInteraction() {
  counter += 1;
  const i = {
    id: `dispatch-${String(counter)}`,
    commandName: 'ping',
    guildId: 'g',
    createdTimestamp: NOW,
    deferred: false,
    replied: false,
    ephemeral: false,
    user: { id: 'u' },
    reply: vi.fn(async () => {
      i.replied = true;
      return Promise.resolve({ resource: { message: { id: 'm' } } });
    }),
    deferReply: vi.fn(async () => {
      i.deferred = true;
      return Promise.resolve();
    }),
    editReply: vi.fn(async () => Promise.resolve({ id: 'm' })),
    followUp: vi.fn(async () => Promise.resolve({ id: 'm' })),
    deleteReply: vi.fn(async () => Promise.resolve()),
    fetchReply: vi.fn(async () => Promise.resolve({ id: 'm' })),
  };
  const spies = { ...i };
  return { i, spies };
}

function fakeClient(execute: (context: { interaction: never }) => Promise<void>): BotClient {
  const options = { getSubcommand: () => null };
  return {
    instanceId: 'x',
    commands: { get: () => ({ deferral: 'ephemeral', execute }) },
    _options: options,
  } as unknown as BotClient;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  vi.mocked(runGuards).mockResolvedValue({ allowed: true });
});

afterEach(() => {
  vi.useRealTimers();
});

function withOptions(i: ReturnType<typeof fakeInteraction>['i']): ChatInputCommandInteraction {
  return Object.assign(i, {
    options: { getSubcommand: () => null },
  }) as unknown as ChatInputCommandInteraction;
}

describe('dispatchChatInputCommand', () => {
  it('reports firstResponseMs on a deferred command, which defers up front', async () => {
    const { i, spies } = fakeInteraction();
    const log = logger();
    const client = fakeClient(async ({ interaction }) => {
      vi.setSystemTime(NOW + 900);
      await (interaction as ChatInputCommandInteraction).editReply({ content: 'x' });
    });

    await dispatchChatInputCommand(client, withOptions(i), log);

    expect(spies.deferReply).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({
        firstResponseMs: 900,
        respond: 'deferred',
        initialResponse: 'defer',
      }),
      'Command executed',
    );
  });

  it('answers an immediate command once, with no deferral, and reports it', async () => {
    const { i, spies } = fakeInteraction();
    const interaction = withOptions(i);
    const log = logger();
    installImmediateGate(interaction, {
      visibility: 'ephemeral',
      respondBy: NOW + 2_000,
      logger: log,
    });
    const client = fakeClient(async ({ interaction: it }) => {
      vi.setSystemTime(NOW + 120);
      await (it as ChatInputCommandInteraction).editReply({ content: 'x' });
    });

    await dispatchChatInputCommand(client, interaction, log);

    expect(spies.deferReply).not.toHaveBeenCalled();
    expect(spies.editReply).not.toHaveBeenCalled();
    expect(spies.reply).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({
        firstResponseMs: 120,
        respond: 'immediate',
        initialResponse: 'reply',
      }),
      'Command executed',
    );
    // The gate was disposed: no deadline timer is left to defer anything.
    expect(vi.getTimerCount()).toBe(0);
  });

  it('rejects a guard in immediate mode with a single ephemeral reply', async () => {
    vi.mocked(runGuards).mockResolvedValue({ allowed: false, message: 'DJ only' });
    const { i, spies } = fakeInteraction();
    const interaction = withOptions(i);
    const log = logger();
    installImmediateGate(interaction, {
      visibility: 'public',
      respondBy: NOW + 2_000,
      logger: log,
    });
    const execute = vi.fn(() => Promise.resolve());

    await dispatchChatInputCommand(fakeClient(execute), interaction, log);

    expect(execute).not.toHaveBeenCalled();
    expect(spies.reply).toHaveBeenCalledWith({ content: 'DJ only', flags: MessageFlags.Ephemeral });
    expect(spies.deleteReply).not.toHaveBeenCalled();
    expect(spies.followUp).not.toHaveBeenCalled();
    expect(spies.deferReply).not.toHaveBeenCalled();
  });

  it('leaves firstResponseMs undefined when nothing was sent', async () => {
    const { i } = fakeInteraction();
    const log = logger();

    await dispatchChatInputCommand(
      fakeClient(() => Promise.resolve()),
      withOptions(i),
      log,
    );

    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ firstResponseMs: undefined }),
      'Command executed',
    );
  });

  it('disposes the gate when the duplicate-id early return is taken', async () => {
    const first = fakeInteraction();
    const dup = fakeInteraction();
    dup.i.id = first.i.id;
    const log = logger();
    installImmediateGate(withOptions(first.i), {
      visibility: 'ephemeral',
      respondBy: NOW + 2_000,
      logger: log,
    });
    installImmediateGate(withOptions(dup.i), {
      visibility: 'ephemeral',
      respondBy: NOW + 2_000,
      logger: log,
    });
    const client = fakeClient(() => Promise.resolve());

    await dispatchChatInputCommand(client, withOptions(first.i), log);
    await dispatchChatInputCommand(client, withOptions(dup.i), log);
    await vi.advanceTimersByTimeAsync(10_000);

    expect(dup.spies.deferReply).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });
});
