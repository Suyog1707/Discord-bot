/**
 * The initial-response gate: whatever order things happen in, Discord gets ONE
 * initial response and everything after it is an edit or a follow-up.
 *
 * The interaction here is a fake that behaves like discord.js's for the parts
 * that matter: `reply`/`deferReply` throw when something was already sent, and
 * set `replied`/`deferred`/`ephemeral` only once the request succeeds.
 */
import { MessageFlags, type ChatInputCommandInteraction } from 'discord.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Logger } from '../lib/logger.js';

import {
  immediateGateOf,
  installImmediateGate,
  InteractionGateClosedError,
  trackFirstResponse,
} from './immediate-response.js';
import { isDeadInteraction } from './interaction-response.js';

const NOW = 1_800_000_000_000;
const MESSAGE = { id: 'msg-1', createdTimestamp: NOW + 40 };

function logger(): Logger & { warn: ReturnType<typeof vi.fn> } {
  const log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => log),
  };
  return log as unknown as Logger & { warn: ReturnType<typeof vi.fn> };
}

function discordError(code: number): Error & { code: number } {
  return Object.assign(new Error(`Discord ${String(code)}`), { code });
}

function isEphemeral(options: unknown): boolean {
  const flags = (options as { flags?: number } | undefined)?.flags ?? 0;
  return (flags & MessageFlags.Ephemeral) !== 0;
}

/** Resolves a request by hand, so a test decides what is in flight. */
function hold(): { promise: Promise<void>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function fakeInteraction() {
  const i = {
    id: 'int-1',
    createdTimestamp: NOW,
    deferred: false,
    replied: false,
    ephemeral: false,
    reply: vi.fn(async (options?: unknown) => {
      if (i.deferred || i.replied) throw new Error('InteractionAlreadyReplied');
      i.replied = true;
      i.ephemeral = isEphemeral(options);
      return Promise.resolve({ resource: { message: MESSAGE } });
    }),
    deferReply: vi.fn(async (options?: unknown) => {
      if (i.deferred || i.replied) throw new Error('InteractionAlreadyReplied');
      i.deferred = true;
      i.ephemeral = isEphemeral(options);
      return Promise.resolve(undefined);
    }),
    editReply: vi.fn(async (..._args: unknown[]) => {
      if (!i.deferred && !i.replied) throw new Error('InteractionNotReplied');
      i.replied = true;
      return Promise.resolve(MESSAGE);
    }),
    followUp: vi.fn(async (..._args: unknown[]) => {
      if (!i.deferred && !i.replied) throw new Error('InteractionNotReplied');
      i.replied = true;
      return Promise.resolve(MESSAGE);
    }),
    deleteReply: vi.fn(async (..._args: unknown[]) => Promise.resolve()),
    fetchReply: vi.fn(async (..._args: unknown[]) => Promise.resolve(MESSAGE)),
  };
  // The gate replaces the methods on `i`, so the spies are kept by reference.
  const { reply, deferReply, editReply, followUp, deleteReply, fetchReply } = i;
  return { i, reply, deferReply, editReply, followUp, deleteReply, fetchReply };
}

type Fake = ReturnType<typeof fakeInteraction>;

function install(
  fake: Fake,
  visibility: 'public' | 'ephemeral' = 'ephemeral',
  respondBy = NOW + 2_000,
) {
  const log = logger();
  const gate = installImmediateGate(fake.i as unknown as ChatInputCommandInteraction, {
    visibility,
    respondBy,
    logger: log,
  });
  const interaction = fake.i as unknown as ChatInputCommandInteraction;
  return { gate, log, interaction };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the first editReply', () => {
  it('becomes ONE ephemeral reply that asks for the response, and returns the Message', async () => {
    const fake = fakeInteraction();
    const reply = fake.reply;
    const edit = fake.editReply;
    const { interaction } = install(fake, 'ephemeral');

    const sent = await interaction.editReply({ content: 'hi' });

    expect(sent).toBe(MESSAGE);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledWith({
      content: 'hi',
      flags: MessageFlags.Ephemeral,
      withResponse: true,
    });
    expect(edit).not.toHaveBeenCalled();
    expect(fake.deferReply).not.toHaveBeenCalled();
  });

  it('is public (no ephemeral flag) for a public command, and accepts a string', async () => {
    const fake = fakeInteraction();
    const reply = fake.reply;
    const { interaction } = install(fake, 'public');

    await interaction.editReply('plain');

    expect(reply).toHaveBeenCalledWith({ content: 'plain', withResponse: true });
  });

  it('drops the fields a reply does not take, and keeps other flags', async () => {
    const fake = fakeInteraction();
    const reply = fake.reply;
    const { interaction } = install(fake, 'ephemeral');

    await interaction.editReply({
      content: 'x',
      message: '@original',
      attachments: [],
      flags: MessageFlags.SuppressEmbeds,
    } as never);

    expect(reply).toHaveBeenCalledWith({
      content: 'x',
      flags: MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds,
      withResponse: true,
    });
  });

  it('falls back to fetching the reply when the response carries no message', async () => {
    const fake = fakeInteraction();
    fake.reply.mockResolvedValueOnce({ resource: null } as never);
    const fetch = fake.fetchReply;
    const { interaction } = install(fake);

    expect(await interaction.editReply({ content: 'hi' })).toBe(MESSAGE);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('makes the second editReply a plain edit', async () => {
    const fake = fakeInteraction();
    const reply = fake.reply;
    const edit = fake.editReply;
    const { interaction } = install(fake);

    await interaction.editReply({ content: 'one' });
    await interaction.editReply({ content: 'two' });

    expect(reply).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenCalledTimes(1);
    expect(edit).toHaveBeenCalledWith({ content: 'two' });
  });

  it('turns a followUp into the initial reply, honouring its own ephemeral flag', async () => {
    const fake = fakeInteraction();
    const reply = fake.reply;
    const { interaction } = install(fake, 'public');

    await interaction.followUp({ content: 'psst', flags: MessageFlags.Ephemeral });

    expect(reply).toHaveBeenCalledWith({
      content: 'psst',
      flags: MessageFlags.Ephemeral,
      withResponse: true,
    });
    expect(fake.followUp).not.toHaveBeenCalled();
  });

  it('passes a first reply through with the caller own flags, then follows up', async () => {
    const fake = fakeInteraction();
    const reply = fake.reply;
    const followUp = fake.followUp;
    const { interaction } = install(fake, 'public');

    await interaction.reply({ content: 'err', flags: MessageFlags.Ephemeral });
    await interaction.reply({ content: 'again' });

    expect(reply).toHaveBeenCalledTimes(1);
    expect(reply).toHaveBeenCalledWith({ content: 'err', flags: MessageFlags.Ephemeral });
    expect(followUp).toHaveBeenCalledWith({ content: 'again' });
    expect(fake.i.ephemeral).toBe(true);
  });

  it('treats deleteReply as a no-op while nothing exists', async () => {
    const fake = fakeInteraction();
    const del = fake.deleteReply;
    const { interaction } = install(fake);

    await expect(interaction.deleteReply()).resolves.toBeUndefined();
    expect(del).not.toHaveBeenCalled();
  });

  it('waits for the initial response before fetching the reply', async () => {
    const fake = fakeInteraction();
    const fetch = fake.fetchReply;
    const { interaction } = install(fake);

    const fetched = interaction.fetchReply();
    await vi.advanceTimersByTimeAsync(10);
    expect(fetch).not.toHaveBeenCalled();

    await interaction.editReply({ content: 'hi' });
    await fetched;
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('a guard rejection', () => {
  it('is a single ephemeral reply: no delete, no follow-up', async () => {
    const fake = fakeInteraction();
    const { interaction } = install(fake, 'public');
    const { rejectGuard } = await import('./interaction-response.js');

    await rejectGuard(interaction, 'Nope', logger());

    expect(fake.reply).toHaveBeenCalledTimes(1);
    expect(fake.reply).toHaveBeenCalledWith({ content: 'Nope', flags: MessageFlags.Ephemeral });
    expect(fake.deleteReply).not.toHaveBeenCalled();
    expect(fake.followUp).not.toHaveBeenCalled();
    expect(fake.deferReply).not.toHaveBeenCalled();
  });
});

describe('the deadline', () => {
  it('defers once with the right visibility when nothing was sent, then edits plainly', async () => {
    const fake = fakeInteraction();
    const { gate, interaction } = install(fake, 'ephemeral');

    await vi.advanceTimersByTimeAsync(1_999);
    expect(fake.deferReply).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(fake.deferReply).toHaveBeenCalledTimes(1);
    expect(fake.deferReply).toHaveBeenCalledWith({ flags: MessageFlags.Ephemeral });
    expect(gate.initialResponse()).toBe('deadline-defer');

    await interaction.editReply({ content: 'late' });
    expect(fake.reply).not.toHaveBeenCalled();
    expect(fake.editReply).toHaveBeenCalledWith({ content: 'late' });
  });

  it('defers publicly for a public command', async () => {
    const fake = fakeInteraction();
    install(fake, 'public');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fake.deferReply).toHaveBeenCalledWith({});
  });

  it('never defers when the command replied first', async () => {
    const fake = fakeInteraction();
    const { interaction } = install(fake);

    await interaction.editReply({ content: 'fast' });
    await vi.advanceTimersByTimeAsync(10_000);

    expect(fake.deferReply).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('is cleared by dispose, which warns that nothing was sent', async () => {
    const fake = fakeInteraction();
    const { gate, log } = install(fake);

    gate.dispose();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(fake.deferReply).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('without responding'));
  });

  it('fires at once when the deadline has already passed', async () => {
    const fake = fakeInteraction();
    install(fake, 'ephemeral', NOW - 500);
    await vi.advanceTimersByTimeAsync(0);
    expect(fake.deferReply).toHaveBeenCalledTimes(1);
  });

  it('turns a second reply after a public deadline defer into delete + ephemeral follow-up', async () => {
    const fake = fakeInteraction();
    const { interaction } = install(fake, 'public');
    await vi.advanceTimersByTimeAsync(2_000);

    await interaction.reply({ content: 'private', flags: MessageFlags.Ephemeral });

    expect(fake.reply).not.toHaveBeenCalled();
    expect(fake.deleteReply).toHaveBeenCalledTimes(1);
    expect(fake.followUp).toHaveBeenCalledWith({
      content: 'private',
      flags: MessageFlags.Ephemeral,
    });
  });

  it('turns a reply after an ephemeral deadline defer into an edit', async () => {
    const fake = fakeInteraction();
    const { interaction } = install(fake, 'ephemeral');
    await vi.advanceTimersByTimeAsync(2_000);

    await interaction.reply({ content: 'oops', flags: MessageFlags.Ephemeral });

    expect(fake.deleteReply).not.toHaveBeenCalled();
    expect(fake.editReply).toHaveBeenCalledWith({ content: 'oops' });
  });
});

describe('concurrent interleavings', () => {
  it('sends no defer when the deadline fires while the reply is in flight', async () => {
    const fake = fakeInteraction();
    const gateOpen = hold();
    fake.reply.mockImplementationOnce(async () => {
      await gateOpen.promise;
      fake.i.replied = true;
      return { resource: { message: MESSAGE } };
    });
    const { interaction } = install(fake);

    const edit = interaction.editReply({ content: 'slow' });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fake.deferReply).not.toHaveBeenCalled();

    gateOpen.release();
    expect(await edit).toBe(MESSAGE);
    expect(fake.deferReply).not.toHaveBeenCalled();
  });

  it('turns a reply made while the deadline defer is in flight into an edit', async () => {
    const fake = fakeInteraction();
    const gateOpen = hold();
    fake.deferReply.mockImplementationOnce(async () => {
      await gateOpen.promise;
      fake.i.deferred = true;
      fake.i.ephemeral = true;
      return undefined;
    });
    const { interaction } = install(fake, 'ephemeral');
    await vi.advanceTimersByTimeAsync(2_000);

    const replying = interaction.reply({ content: 'raced', flags: MessageFlags.Ephemeral });
    await vi.advanceTimersByTimeAsync(10);
    expect(fake.editReply).not.toHaveBeenCalled();

    gateOpen.release();
    await replying;
    expect(fake.reply).not.toHaveBeenCalled();
    expect(fake.editReply).toHaveBeenCalledTimes(1);
  });

  it('does delete + ephemeral follow-up when a public deadline defer was in flight', async () => {
    const fake = fakeInteraction();
    const gateOpen = hold();
    fake.deferReply.mockImplementationOnce(async () => {
      await gateOpen.promise;
      fake.i.deferred = true;
      fake.i.ephemeral = false;
      return undefined;
    });
    const { interaction } = install(fake, 'public');
    await vi.advanceTimersByTimeAsync(2_000);

    const replying = interaction.reply({ content: 'raced', flags: MessageFlags.Ephemeral });
    gateOpen.release();
    await replying;

    expect(fake.deleteReply).toHaveBeenCalledTimes(1);
    expect(fake.followUp).toHaveBeenCalledTimes(1);
  });

  it('turns two concurrent editReply calls into one reply and one edit', async () => {
    const fake = fakeInteraction();
    const gateOpen = hold();
    fake.reply.mockImplementationOnce(async () => {
      await gateOpen.promise;
      fake.i.replied = true;
      return { resource: { message: MESSAGE } };
    });
    const { interaction } = install(fake);

    const first = interaction.editReply({ content: 'a' });
    const second = interaction.editReply({ content: 'b' });
    gateOpen.release();
    await Promise.all([first, second]);

    expect(fake.reply).toHaveBeenCalledTimes(1);
    expect(fake.editReply).toHaveBeenCalledTimes(1);
    expect(fake.editReply).toHaveBeenCalledWith({ content: 'b' });
  });

  it('lets a command deferReply become the initial response, with no deadline defer after', async () => {
    const fake = fakeInteraction();
    const { gate, interaction } = install(fake, 'public');

    await interaction.deferReply();
    await vi.advanceTimersByTimeAsync(5_000);

    expect(fake.deferReply).toHaveBeenCalledTimes(1);
    expect(gate.initialResponse()).toBe('defer');
  });
});

describe('a dead interaction', () => {
  it.each([40060, 10062])('stops everything after %i on the initial reply', async (code) => {
    const fake = fakeInteraction();
    fake.reply.mockRejectedValueOnce(discordError(code));
    const { gate, interaction, log } = install(fake);

    await expect(interaction.editReply({ content: 'x' })).rejects.toMatchObject({ code });
    expect(gate.state()).toBe('dead');
    expect(log.warn).toHaveBeenCalled();

    for (const call of [
      () => interaction.editReply({ content: 'y' }),
      () => interaction.followUp({ content: 'y' }),
      () => interaction.reply({ content: 'y' }),
      () => interaction.deleteReply(),
      () => interaction.fetchReply(),
    ]) {
      const error: unknown = await call().then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(InteractionGateClosedError);
      expect(isDeadInteraction(error)).toBe(true);
      expect((error as { code: number }).code).toBe(code);
    }
    expect(fake.reply).toHaveBeenCalledTimes(1);
    expect(fake.followUp).not.toHaveBeenCalled();
    expect(fake.editReply).not.toHaveBeenCalled();
  });

  it('does not leak an unhandled rejection from the deadline timer', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const fake = fakeInteraction();
      fake.deferReply.mockRejectedValueOnce(discordError(40060));
      const { gate, log } = install(fake);

      await vi.advanceTimersByTimeAsync(2_000);
      vi.useRealTimers();
      await new Promise((resolve) => setImmediate(resolve));

      expect(gate.state()).toBe('dead');
      expect(log.warn).toHaveBeenCalled();
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('retries as the initial response after an ambiguous failure', async () => {
    const fake = fakeInteraction();
    fake.reply.mockRejectedValueOnce(Object.assign(new Error('503'), { status: 503 }));
    const { gate, interaction } = install(fake);

    await expect(interaction.editReply({ content: 'x' })).rejects.toThrow('503');
    expect(gate.state()).toBe('pending');

    await interaction.reply({ content: 'err', flags: MessageFlags.Ephemeral });
    expect(gate.state()).toBe('sent');
  });

  it('reads 40060 on a retry after an ambiguous failure as "it had landed", keeping the kind', async () => {
    const fake = fakeInteraction();
    fake.reply.mockRejectedValueOnce(Object.assign(new Error('503'), { status: 503 }));
    const { gate, interaction } = install(fake);

    await expect(interaction.editReply({ content: 'x' })).rejects.toThrow('503');
    fake.reply.mockRejectedValueOnce(discordError(40060));
    // The call that got the 40060 is re-run once as a call on a sent interaction.
    await interaction.reply({ content: 'err' });

    expect(fake.followUp).toHaveBeenCalledWith({ content: 'err' });
    expect(fake.i.replied).toBe(true);
    expect(gate.state()).toBe('sent');
    expect(gate.initialResponse()).toBe('reply');
    await interaction.editReply({ content: 'still editable' });
    expect(fake.editReply).toHaveBeenCalledWith({ content: 'still editable' });
  });

  it('does not count a local throw while building the request as an ambiguous attempt', async () => {
    const fake = fakeInteraction();
    const { gate, interaction } = install(fake);

    await expect(
      interaction.editReply({ content: 'x', flags: 'NotAFlag' } as never),
    ).rejects.toThrow();
    fake.reply.mockRejectedValueOnce(discordError(40060));
    await expect(interaction.reply({ content: 'y' })).rejects.toMatchObject({ code: 40060 });

    expect(gate.state()).toBe('dead');
  });

  it('keeps 10062 dead even after an ambiguous failure', async () => {
    const fake = fakeInteraction();
    fake.reply.mockRejectedValueOnce(Object.assign(new Error('503'), { status: 503 }));
    const { gate, interaction } = install(fake);

    await expect(interaction.editReply({ content: 'x' })).rejects.toThrow('503');
    fake.reply.mockRejectedValueOnce(discordError(10062));
    await expect(interaction.reply({ content: 'err' })).rejects.toMatchObject({ code: 10062 });
    expect(gate.state()).toBe('dead');
  });

  it('goes to sent, not pending, when discord.js shows the reply landed but the fetch failed', async () => {
    const fake = fakeInteraction();
    fake.reply.mockImplementationOnce(() => {
      fake.i.replied = true;
      return Promise.resolve({ resource: null } as never);
    });
    fake.fetchReply.mockRejectedValueOnce(new Error('fetch failed'));
    const { gate, interaction } = install(fake);

    await expect(interaction.editReply({ content: 'x' })).rejects.toThrow('fetch failed');
    expect(gate.state()).toBe('sent');
    await interaction.editReply({ content: 'y' });
    expect(fake.editReply).toHaveBeenCalledTimes(1);
    expect(fake.reply).toHaveBeenCalledTimes(1);
  });

  it('survives a synchronous throw while building the request, instead of hanging', async () => {
    const fake = fakeInteraction();
    const { gate, interaction } = install(fake);

    await expect(
      interaction.editReply({ content: 'x', flags: 'NotAFlag' } as never),
    ).rejects.toThrow();
    expect(gate.state()).toBe('pending');

    const next = interaction.reply({ content: 'ok', flags: MessageFlags.Ephemeral });
    const outcome = await Promise.race([
      next.then(() => 'done'),
      new Promise((resolve) =>
        setImmediate(() => {
          resolve('hung');
        }),
      ),
    ]);
    expect(outcome).toBe('done');
    expect(gate.state()).toBe('sent');
  }, 2_000);

  it('applies the command visibility to a first followUp, OR-ed with the caller flags', async () => {
    const fake = fakeInteraction();
    const { interaction } = install(fake, 'ephemeral');

    await interaction.followUp({ content: 'x', flags: MessageFlags.SuppressEmbeds });

    expect(fake.reply).toHaveBeenCalledWith({
      content: 'x',
      flags: MessageFlags.Ephemeral | MessageFlags.SuppressEmbeds,
      withResponse: true,
    });
  });
});

describe('bookkeeping', () => {
  it('registers the gate for the dispatcher to find', () => {
    const fake = fakeInteraction();
    const { gate } = install(fake);
    expect(immediateGateOf(fake.i)).toBe(gate);
    expect(immediateGateOf({})).toBeUndefined();
  });

  it('records the first content-bearing response, not a deferral', async () => {
    const fake = fakeInteraction();
    const { interaction } = install(fake, 'ephemeral');
    let clock = NOW;
    const firstResponseMs = trackFirstResponse(interaction, () => clock);

    await vi.advanceTimersByTimeAsync(2_000);
    expect(firstResponseMs()).toBeUndefined();

    clock = NOW + 2_300;
    await interaction.editReply({ content: 'a' });
    clock = NOW + 9_000;
    await interaction.editReply({ content: 'b' });
    expect(firstResponseMs()).toBe(2_300);
  });
});
