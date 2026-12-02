/**
 * Running one slash command, however it got here.
 *
 * A command used to arrive exactly one way: as a gateway event on the bot that
 * registered it. It now arrives two ways — that, and off a Redis queue after
 * the command router picked this bot for the caller's voice channel — and both
 * have to behave identically. Not "similarly": the ordering below is load
 * bearing in ways that are invisible until it is wrong.
 *
 * So it lives in one function that neither path may fork. The routed path
 * differs in exactly one respect, that the acknowledgement has already been
 * sent (it may still be in flight; see `ackPending`), and even that is
 * expressed by the interaction saying so rather than by a flag this function
 * branches on.
 */
import { userErrorMessage, toAppError } from '@discord-music/shared';
import type { ChatInputCommandInteraction } from 'discord.js';

import type { Logger } from '../lib/logger.js';

import type { BotClient } from './bot-client.js';
import { resolveDeferral, subcommandOf } from './command.js';
import { runGuards } from './guards.js';
import { immediateGateOf, trackFirstResponse } from './immediate-response.js';
import {
  acknowledge,
  claimInteraction,
  rejectGuard,
  replyWithError,
} from './interaction-response.js';

export async function dispatchChatInputCommand(
  client: BotClient,
  interaction: ChatInputCommandInteraction,
  logger: Logger,
): Promise<void> {
  // Exactly one handler owns an interaction. A duplicate id means the same
  // event was delivered or dispatched twice — the second attempt could only
  // ever fail with 40060/10062, so it is dropped and reported instead of being
  // allowed to race the first.
  if (!claimInteraction(interaction.id)) {
    logger.error(
      {
        interactionId: interaction.id,
        command: interaction.commandName,
        instanceId: client.instanceId,
        pid: process.pid,
      },
      'Duplicate dispatch for the same interaction id — dropping. ' +
        'This means duplicate listeners or a second bot process sharing the token.',
    );
    immediateGateOf(interaction)?.dispose();
    return;
  }

  // Installed first, outermost, so it sees the calls exactly as the command
  // made them in both modes.
  const gate = immediateGateOf(interaction);
  const firstResponseMs = trackFirstResponse(interaction);
  try {
    await runClaimedCommand(client, interaction, logger, gate, firstResponseMs);
  } finally {
    // An immediate command that never answered must not leave a deadline timer
    // behind to defer an interaction nobody is working on.
    gate?.dispose();
  }
}

async function runClaimedCommand(
  client: BotClient,
  interaction: ChatInputCommandInteraction,
  logger: Logger,
  gate: ReturnType<typeof immediateGateOf>,
  firstResponseMs: () => number | undefined,
): Promise<void> {
  const command = client.commands.get(interaction.commandName);

  const commandLogger = logger.child({
    command: interaction.commandName,
    guildId: interaction.guildId ?? undefined,
    userId: interaction.user.id,
    interactionId: interaction.id,
  });

  if (!command) {
    // Usually a stale registration — the command was removed but not redeployed.
    commandLogger.warn('Received unknown command');
    await replyWithError(interaction, 'That command is no longer available.', commandLogger);
    return;
  }

  const startedAt = Date.now();
  // How long the interaction had already been alive when it reached us. A
  // value close to Discord's three-second budget is the signal that the
  // acknowledgement is at risk, whatever the eventual outcome. On a routed
  // command this includes the hop through the router, so read it alongside
  // `routeLatencyMs` rather than on its own.
  const receivedAgeMs = startedAt - interaction.createdTimestamp;

  // Acknowledge before anything else: every line below this point — guards
  // included — performs remote I/O, and none of it may run inside Discord's
  // three-second window. Commands opt out of nothing; they only choose
  // whether the placeholder is public.
  //
  // On a routed command the router has already sent this (its reply may still
  // be on the wire), and `acknowledge` sees an interaction that is deferred and
  // returns immediately. That is why
  // the routed path can share this code rather than branch around it.
  const deferral = resolveDeferral(command.deferral, subcommandOf(interaction));

  // An immediate command is not acknowledged up front: its first response is
  // the initial callback, and the gate defers on its behalf at the deadline.
  if (gate === undefined) {
    const alive = await acknowledge(interaction, deferral, commandLogger);
    if (!alive) return;
    commandLogger.debug(
      { ackMs: Date.now() - startedAt, receivedAgeMs, deferral },
      'Interaction acknowledged',
    );
  }

  /** Fields shared by the outcome lines, read when the line is written. */
  const responseFields = (): Record<string, unknown> => ({
    respond: gate === undefined ? 'deferred' : 'immediate',
    initialResponse: gate === undefined ? 'defer' : gate.initialResponse(),
    firstResponseMs: firstResponseMs(),
  });

  // Guards cover guild-only, permissions, cooldowns and the DJ role.
  const guardStartedAt = Date.now();
  try {
    const guard = await runGuards(client, command, interaction);
    if (!guard.allowed) {
      await rejectGuard(
        interaction,
        guard.message ?? 'You cannot use that right now.',
        commandLogger,
      );
      return;
    }
  } catch (error) {
    // A guard that *errors* (e.g. settings lookup with the DB down) must not
    // dead-end the interaction with silence.
    commandLogger.error({ err: error }, 'Guard evaluation failed');
    await replyWithError(
      interaction,
      `Unable to check command permissions: ${userErrorMessage(error)}`,
      commandLogger,
    );
    return;
  }
  const guardMs = Date.now() - guardStartedAt;

  try {
    await command.execute({ interaction, logger: commandLogger });
    commandLogger.info(
      { durationMs: Date.now() - startedAt, guardMs, receivedAgeMs, ...responseFields() },
      'Command executed',
    );
  } catch (error) {
    const appError = toAppError(error);

    // Expected failures (bad input, not found) are warnings, not incidents.
    const level = appError.expected ? 'warn' : 'error';
    commandLogger[level](
      {
        err: appError,
        durationMs: Date.now() - startedAt,
        guardMs,
        receivedAgeMs,
        acknowledged: interaction.deferred || interaction.replied,
        ...responseFields(),
      },
      'Command failed',
    );

    // replyWithError never throws: a dead interaction is logged and dropped
    // rather than retried into a second Unknown interaction.
    await replyWithError(interaction, userErrorMessage(error), commandLogger);
  }
}
