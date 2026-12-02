/**
 * Turning a routed payload back into a real interaction.
 *
 * A command that arrives over Redis is the same JSON Discord would have sent
 * down the gateway — so rather than adapting every call site to a second kind
 * of interaction, the payload is handed to discord.js and it builds the real
 * thing. Thirty-five command files are untouched.
 *
 * The reason this works at all, and it looks wrong until you check it:
 * `BaseInteraction` takes `applicationId` from the **payload**, not from the
 * client, and `CommandInteraction` builds its reply webhook from that with
 * `auth: false`. So a player bot replying to a command registered to the
 * primary's application sends
 * `PATCH /webhooks/{payload.application_id}/{token}/messages/@original` —
 * exactly right, authorised by the interaction token rather than by any bot
 * token. `client.application.id` is never consulted on the reply path.
 *
 * That is undocumented-but-stable behaviour, which is why `discord.js` is
 * pinned to an exact version in `apps/bot/package.json` — no caret — and why
 * `interaction-rehydrate.test.ts` asserts the outgoing route carries the
 * payload's application id. Between them, a version bump that changed this
 * becomes a red test rather than every routed reply 404ing in production.
 */
import type { DeferralMode } from '@discord-music/shared';
import {
  ButtonInteraction,
  ChatInputCommandInteraction,
  ComponentType,
  StringSelectMenuInteraction,
  type APIChatInputApplicationCommandInteraction,
  type APIMessageComponentInteraction,
  type Client,
  type MessageComponentInteraction,
} from 'discord.js';

import type { Logger } from '../lib/logger.js';

import { installImmediateGate } from './immediate-response.js';

/**
 * discord.js marks interaction constructors as internal, because the gateway
 * is normally the only thing that builds one. A routed command is the same
 * payload arriving by another road, so the constructor is reached through one
 * documented cast rather than by reimplementing the class — which would mean
 * reimplementing the option resolver, the reply webhook and the error types
 * with it.
 */
type InteractionConstructor = new (
  client: Client<true>,
  data: APIChatInputApplicationCommandInteraction,
) => ChatInputCommandInteraction;

const Construct = ChatInputCommandInteraction as unknown as InteractionConstructor;

/**
 * Rebuild an interaction the router has acknowledged (or is acknowledging).
 *
 * @param deferral What the router actually sent, not what this bot would have
 * chosen. If the two disagreed, `rejectGuard` would try to delete a public
 * placeholder that was never public and Discord would answer 404.
 * @param acknowledged Given when the router's acknowledgement may still be in
 * flight: responses wait for it (see `holdResponsesUntil`).
 * @param immediate Given when the router sent NOTHING (`respondBy` on the
 * envelope): the interaction is rebuilt un-acknowledged and a gate makes the
 * command's first response the initial callback (see `immediate-response.ts`).
 * `acknowledged` is ignored then, as there is no acknowledgement to wait for.
 */
export function rehydrateChatInputInteraction(
  client: Client<true>,
  payload: APIChatInputApplicationCommandInteraction,
  deferral: DeferralMode,
  acknowledged?: Promise<void>,
  immediate?: { readonly respondBy: number; readonly logger: Logger },
): ChatInputCommandInteraction {
  const interaction = new Construct(client, payload);

  if (immediate !== undefined) {
    // Nothing has been sent, so discord.js's own state says so (`ephemeral`
    // stays null until something is). The originals keep `deferred`/`replied`/
    // `ephemeral` truthful from here on; the visibility lives in the gate.
    interaction.deferred = false;
    interaction.replied = false;
    installImmediateGate(interaction, {
      visibility: deferral,
      respondBy: immediate.respondBy,
      logger: immediate.logger,
    });
    return interaction;
  }

  /**
   * Reflect the acknowledgement that has already gone out.
   *
   * These are plain writable fields, not getters, and setting them is what
   * makes every branch in `interaction-response.ts` choose the same path it
   * would have chosen on the gateway: `acknowledge` short-circuits,
   * `editReply` and `followUp` pass their "already acknowledged" assertions,
   * and `rejectGuard` reads `ephemeral` to decide whether the placeholder is
   * public and therefore has to be deleted.
   */
  interaction.deferred = true;
  interaction.replied = false;
  interaction.ephemeral = deferral === 'ephemeral';

  if (acknowledged !== undefined) holdResponsesUntil(interaction, acknowledged);

  return interaction;
}

/** Every method that talks to the interaction's reply webhook. */
const RESPONSE_METHODS = ['editReply', 'followUp', 'deleteReply', 'fetchReply'] as const;

/**
 * Make every response wait for the router's acknowledgement.
 *
 * The router hands a fresh command over before Discord has confirmed its
 * "thinking…", so the command can join voice and search during that round
 * trip. Answering is the one thing that cannot start early — there is no
 * original reply to edit until the acknowledgement lands — so only the
 * response methods are held, on this one instance. Everything else, and every
 * command file, runs exactly as before.
 *
 * `acknowledged` rejects when the acknowledgement failed; the held call then
 * rejects with it, the same way the call itself would have failed.
 */
function holdResponsesUntil(
  interaction: ChatInputCommandInteraction,
  acknowledged: Promise<void>,
): void {
  // Nothing may be left unobserved while no response has asked yet.
  acknowledged.catch(() => undefined);
  const target = interaction as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of RESPONSE_METHODS) {
    const original = target[name];
    if (typeof original !== 'function') continue;
    target[name] = async (...args: unknown[]) => {
      await acknowledged;
      return original.apply(interaction, args);
    };
  }
}

type ComponentConstructor = new (
  client: Client<true>,
  data: APIMessageComponentInteraction,
) => MessageComponentInteraction;

/**
 * The same trick for a button or a select menu.
 *
 * Needed because setting an interactions endpoint URL diverts *all* of an
 * application's interactions, not only its commands — so the primary's own
 * controller buttons arrive this way too, and have to keep working.
 *
 * Marked deferred rather than ephemeral: the router answers a component with a
 * deferred *update*, which changes nothing on screen, so `editReply` edits the
 * message the button sits on and `followUp` speaks beside it.
 */
export function rehydrateComponentInteraction(
  client: Client<true>,
  payload: APIMessageComponentInteraction,
): MessageComponentInteraction {
  const Component = (payload.data.component_type === ComponentType.StringSelect
    ? StringSelectMenuInteraction
    : ButtonInteraction) as unknown as ComponentConstructor;

  const interaction = new Component(client, payload);
  interaction.deferred = true;
  interaction.replied = false;
  interaction.ephemeral = false;

  return interaction;
}
