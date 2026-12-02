/** `/nowplaying` — details, progress and transport buttons for the current track. */

import type { BotClient } from '../../core/bot-client.js';
import { defineCommand, SlashCommandBuilder } from '../../core/command.js';
import { renderNowPlaying } from '../../music/now-playing-view.js';
import { requireRouter, resolveRoomPlayer } from '../../music/voice-context.js';

export default defineCommand({
  data: new SlashCommandBuilder()
    .setName('nowplaying')
    .setDescription('Show what is currently playing.'),
  category: 'music',
  respond: 'immediate',
  guildOnly: true,
  cooldownSeconds: 3,

  async execute({ interaction }) {
    const client = interaction.client as BotClient;
    const router = requireRouter(client);
    const player = resolveRoomPlayer(router, interaction);

    if (player?.queue.current == null) {
      await interaction.editReply({ content: 'Nothing is playing.' });
      return;
    }

    const view = renderNowPlaying(player);
    await interaction.editReply({ ...view });
  },
});
