/**
 * Proof that a command can run from raw JSON, with no gateway and no network.
 *
 * The last test in this file is the important one. Everything about routing
 * rests on discord.js taking `application_id` from the payload rather than
 * from the client — if a version bump ever changed that, every routed reply
 * would 404 in production and nothing else here would notice.
 */
import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  Client,
  InteractionType,
  PermissionFlagsBits,
  type APIChatInputApplicationCommandInteraction,
} from 'discord.js';
import { describe, expect, it, vi } from 'vitest';

import type { Logger } from '../lib/logger.js';

import { immediateGateOf } from './immediate-response.js';
import { rehydrateChatInputInteraction } from './interaction-rehydrate.js';

const APPLICATION_ID = '111111111111111111';
const INTERACTION_ID = '222222222222222222';
const GUILD_ID = '333333333333333333';
const CHANNEL_ID = '444444444444444444';
const USER_ID = '555555555555555555';
const TOKEN = 'an-interaction-token';

/**
 * A client that never connects.
 *
 * `new Client()` builds every manager without opening a socket, which is all
 * rehydration needs — and `entitlements: []` on the payload keeps the
 * constructor from reaching for `client.application`, which is null until
 * ready.
 */
function offlineClient(): Client<true> {
  return new Client({ intents: [] });
}

function payload(
  overrides: Partial<APIChatInputApplicationCommandInteraction> = {},
): APIChatInputApplicationCommandInteraction {
  return {
    id: INTERACTION_ID,
    application_id: APPLICATION_ID,
    type: InteractionType.ApplicationCommand,
    token: TOKEN,
    version: 1,
    guild_id: GUILD_ID,
    channel_id: CHANNEL_ID,
    channel: { id: CHANNEL_ID, type: 0 },
    app_permissions: '8',
    entitlements: [],
    authorizing_integration_owners: {},
    locale: 'en-GB',
    member: {
      user: {
        id: USER_ID,
        username: 'listener',
        discriminator: '0',
        avatar: null,
        global_name: null,
      },
      roles: [],
      joined_at: '2024-01-01T00:00:00.000Z',
      deaf: false,
      mute: false,
      flags: 0,
      permissions: String(PermissionFlagsBits.ManageGuild),
    },
    data: {
      id: '1',
      name: 'remove',
      type: ApplicationCommandType.ChatInput,
      options: [{ name: 'position', type: ApplicationCommandOptionType.Integer, value: 3 }],
    },
    ...overrides,
  } as APIChatInputApplicationCommandInteraction;
}

describe('rehydrateChatInputInteraction', () => {
  it('rebuilds the command and its options', () => {
    const interaction = rehydrateChatInputInteraction(offlineClient(), payload(), 'ephemeral');

    expect(interaction.commandName).toBe('remove');
    expect(interaction.options.getInteger('position', true)).toBe(3);
    expect(interaction.user.id).toBe(USER_ID);
    expect(interaction.guildId).toBe(GUILD_ID);
    expect(interaction.channelId).toBe(CHANNEL_ID);
  });

  it('carries the permissions Discord already resolved for the channel', () => {
    // Better than anything the bot could compute locally, and what the
    // `botPermissions` guard reads.
    const interaction = rehydrateChatInputInteraction(offlineClient(), payload(), 'ephemeral');

    expect(interaction.memberPermissions?.has(PermissionFlagsBits.ManageGuild)).toBe(true);
  });

  it('unwraps a subcommand group', () => {
    const interaction = rehydrateChatInputInteraction(
      offlineClient(),
      payload({
        data: {
          id: '1',
          name: 'playlist',
          type: ApplicationCommandType.ChatInput,
          options: [
            {
              name: 'manage',
              type: ApplicationCommandOptionType.SubcommandGroup,
              options: [{ name: 'rename', type: ApplicationCommandOptionType.Subcommand }],
            },
          ],
        },
      }),
      'ephemeral',
    );

    expect(interaction.options.getSubcommandGroup()).toBe('manage');
    expect(interaction.options.getSubcommand()).toBe('rename');
  });

  it('reflects the acknowledgement the router already sent', () => {
    const ephemeral = rehydrateChatInputInteraction(offlineClient(), payload(), 'ephemeral');
    expect(ephemeral.deferred).toBe(true);
    expect(ephemeral.replied).toBe(false);
    expect(ephemeral.ephemeral).toBe(true);

    const publicly = rehydrateChatInputInteraction(offlineClient(), payload(), 'public');
    expect(publicly.ephemeral).toBe(false);
  });

  /**
   * The canary.
   *
   * A routed command is answered by a bot whose own application id is NOT the
   * one that owns the interaction. This asserts the reply goes to the payload's
   * application — the single fact the whole design rests on.
   */
  it('replies under the application that owns the interaction, not the bot', async () => {
    const client = offlineClient();
    const patch = vi
      .spyOn(client.rest, 'patch')
      .mockResolvedValue({ id: '1', channel_id: CHANNEL_ID });

    const interaction = rehydrateChatInputInteraction(client, payload(), 'ephemeral');
    await interaction.editReply({ content: 'done' });

    expect(patch).toHaveBeenCalledTimes(1);
    const [route, options] = patch.mock.calls[0] ?? [];

    // `@original` arrives percent-encoded; the id in front of it is the point.
    // This client has no application of its own — it never logged in — so the
    // only place that id can have come from is the payload.
    expect(route).toBe(`/webhooks/${APPLICATION_ID}/${TOKEN}/messages/%40original`);
    // Authorised by the interaction token in the path; sending a bot token
    // here would be the mistake, not the omission.
    expect(options).toMatchObject({ auth: false });
  });

  describe('with an acknowledgement still in flight', () => {
    /** A promise settled by hand, so a test decides when the ack lands. */
    function deferred(): {
      promise: Promise<void>;
      resolve: () => void;
      reject: (e: Error) => void;
    } {
      let resolve!: () => void;
      let reject!: (e: Error) => void;
      const promise = new Promise<void>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    }

    it('holds editReply until the acknowledgement lands, then sends it', async () => {
      const client = offlineClient();
      const patch = vi
        .spyOn(client.rest, 'patch')
        .mockResolvedValue({ id: '1', channel_id: CHANNEL_ID });
      const ack = deferred();

      const interaction = rehydrateChatInputInteraction(client, payload(), 'public', ack.promise);
      const edit = interaction.editReply({ content: 'done' });
      await new Promise((resolve) => setImmediate(resolve));
      expect(patch).not.toHaveBeenCalled();

      ack.resolve();
      await edit;
      expect(patch).toHaveBeenCalledTimes(1);
    });

    it('holds followUp until the acknowledgement lands, then sends it', async () => {
      const client = offlineClient();
      const post = vi
        .spyOn(client.rest, 'post')
        .mockResolvedValue({ id: '1', channel_id: CHANNEL_ID });
      const ack = deferred();

      const interaction = rehydrateChatInputInteraction(client, payload(), 'public', ack.promise);
      const followUp = interaction.followUp({ content: 'more' });
      await new Promise((resolve) => setImmediate(resolve));
      expect(post).not.toHaveBeenCalled();

      ack.resolve();
      await followUp;
      expect(post).toHaveBeenCalledTimes(1);
    });

    it('rejects editReply and followUp with the acknowledgement error, sending nothing', async () => {
      const client = offlineClient();
      const patch = vi.spyOn(client.rest, 'patch').mockResolvedValue({});
      const post = vi.spyOn(client.rest, 'post').mockResolvedValue({});
      const failure = Object.assign(new Error('not acknowledged'), { code: 10062 });
      const ack = deferred();

      const interaction = rehydrateChatInputInteraction(client, payload(), 'public', ack.promise);
      const edit = interaction.editReply({ content: 'done' });
      const followUp = interaction.followUp({ content: 'more' });
      ack.reject(failure);

      await expect(edit).rejects.toBe(failure);
      await expect(followUp).rejects.toBe(failure);
      expect(patch).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    });

    it('does not report an unhandled rejection when nothing is ever sent', async () => {
      const failure = new Error('not acknowledged');
      const unhandled = vi.fn();
      process.on('unhandledRejection', unhandled);
      try {
        rehydrateChatInputInteraction(
          offlineClient(),
          payload(),
          'public',
          Promise.reject(failure),
        );
        await new Promise((resolve) => setImmediate(resolve));
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off('unhandledRejection', unhandled);
      }
    });
  });

  it('sends immediately when no acknowledgement is given, as before', async () => {
    const client = offlineClient();
    const patch = vi
      .spyOn(client.rest, 'patch')
      .mockResolvedValue({ id: '1', channel_id: CHANNEL_ID });

    const interaction = rehydrateChatInputInteraction(client, payload(), 'public');
    await interaction.editReply({ content: 'done' });

    expect(patch).toHaveBeenCalledTimes(1);
  });
});

describe('rehydrating without an acknowledgement (immediate mode)', () => {
  const log = {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    child: vi.fn(() => log),
  } as unknown as Logger;

  it('is not deferred, reflects the visibility, and installs a gate', () => {
    const interaction = rehydrateChatInputInteraction(
      offlineClient(),
      payload(),
      'ephemeral',
      undefined,
      { respondBy: Date.now() + 60_000, logger: log },
    );
    const gate = immediateGateOf(interaction);

    expect(interaction.deferred).toBe(false);
    expect(interaction.replied).toBe(false);
    expect(interaction.ephemeral).toBeNull();
    expect(gate?.state()).toBe('pending');
    gate?.dispose();
  });

  it('turns the first editReply into one initial callback, then edits', async () => {
    const client = offlineClient();
    const message = { id: '9', channel_id: CHANNEL_ID };
    const post = vi.spyOn(client.rest, 'post').mockResolvedValue({
      interaction: { id: INTERACTION_ID },
      resource: { type: 4, message },
    });
    const patch = vi.spyOn(client.rest, 'patch').mockResolvedValue(message);

    const interaction = rehydrateChatInputInteraction(client, payload(), 'ephemeral', undefined, {
      respondBy: Date.now() + 60_000,
      logger: log,
    });
    const sent = await interaction.editReply({ content: 'one' });
    await interaction.editReply({ content: 'two' });

    expect(post).toHaveBeenCalledTimes(1);
    const [route, options] = post.mock.calls[0] ?? [];
    expect(route).toBe(`/interactions/${INTERACTION_ID}/${TOKEN}/callback`);
    expect(options).toMatchObject({
      auth: false,
      body: { type: 4, data: { flags: 64 } },
    });
    expect(sent.id).toBe('9');
    expect(patch).toHaveBeenCalledTimes(1);
    // discord.js's own state stays truthful.
    expect(interaction.replied).toBe(true);
    expect(interaction.ephemeral).toBe(true);
    immediateGateOf(interaction)?.dispose();
  });

  it('without the immediate option rehydrates deferred, with no gate, as before', () => {
    const interaction = rehydrateChatInputInteraction(offlineClient(), payload(), 'ephemeral');
    expect(interaction.deferred).toBe(true);
    expect(immediateGateOf(interaction)).toBeUndefined();
  });
});
