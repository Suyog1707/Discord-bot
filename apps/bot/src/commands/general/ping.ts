/**
 * `/ping` — scaffold smoke test.
 *
 * Exists so Phase 1 can verify the full path end to end: registry discovery →
 * deployment payload → gateway dispatch → reply. The real command surface
 * arrives in Phase 3.
 */

import { defineCommand, SlashCommandBuilder } from '../../core/command.js';

export default defineCommand({
  data: new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Check whether the bot is responsive and view its latency.'),
  category: 'general',
  respond: 'immediate',
  cooldownSeconds: 5,

  async execute({ interaction }) {
    // The first `editReply` is the first message we actually put on the
    // channel. When routed it is converted into the initial interaction
    // callback and still resolves to the created Message; when deferred it
    // edits the placeholder. Either way the round trip is measured against it,
    // from the interaction's creation.
    const sent = await interaction.editReply({ content: 'Pinging…' });

    const roundTripMs = sent.createdTimestamp - interaction.createdTimestamp;
    // -1 means the heartbeat has not completed yet, right after connecting.
    const websocketMs = Math.round(interaction.client.ws.ping);

    await interaction.editReply({
      content: [
        '**Pong!**',
        `Round trip: \`${String(roundTripMs)}ms\``,
        `WebSocket: ${websocketMs < 0 ? '`measuring…`' : `\`${String(websocketMs)}ms\``}`,
      ].join('\n'),
    });
  },
});
