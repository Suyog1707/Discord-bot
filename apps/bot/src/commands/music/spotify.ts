/**
 * `/spotify` — account linking status and the linked user's playlists,
 * browsable in Discord with play/queue/import actions.
 *
 * OAuth itself happens on the dashboard (a bot cannot host a browser
 * redirect), so `connect` hands out the settings link. Playback never
 * streams from Spotify: tracks resolve through Lavalink search from
 * metadata, the same path as Spotify URLs in `/play`.
 */
import {
  baseCustomId,
  NotFoundError,
  userErrorMessage,
  UpstreamError,
  withComponentOwner,
} from '@discord-music/shared';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  StringSelectMenuBuilder,
  type ChatInputCommandInteraction,
  type MessageActionRowComponentBuilder,
} from 'discord.js';

import { getEnv } from '../../config/env.js';
import type { BotClient } from '../../core/bot-client.js';
import { defineCommand, SlashCommandBuilder } from '../../core/command.js';
import type { SpotifyImportResult, UserPlaylist } from '../../services/spotify-service.js';
import { CollectionQueuer } from '../../music/collection-queuer.js';
import type { GuildPlayer } from '../../music/guild-player.js';
import { withLeftOut, type LeftOutSong } from '../../music/left-out.js';
import { pendingFromSpotify } from '../../music/music-manager.js';
import { requireRouter, requireVoiceContext } from '../../music/voice-context.js';

const EMBED_COLOR = 0x1db954; // Spotify green
const PAGE_SIZE = 10;
/** How long the browser stays interactive. */
const BROWSE_TTL_MS = 5 * 60_000;

function dashboardSettingsUrl(): string | null {
  const base = getEnv().DASHBOARD_URL;
  return base === undefined ? null : `${base.replace(/\/$/u, '')}/dashboard/settings`;
}

function clip(text: string, max = 100): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function pageView(items: readonly UserPlaylist[], page: number, botId: string) {
  const totalPages = Math.max(Math.ceil(items.length / PAGE_SIZE), 1);
  const slice = items.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);

  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle('Your Spotify playlists')
    .setDescription(
      slice
        .map((item, index) => {
          const number = page * PAGE_SIZE + index + 1;
          const owner = item.owner === null ? '' : ` · by ${item.owner}`;
          const count = item.trackCount === null ? '' : ` · ${String(item.trackCount)} tracks`;
          return `**${String(number)}.** ${item.name}${count}${owner}`;
        })
        .join('\n'),
    )
    .setFooter({
      text: `Page ${String(page + 1)}/${String(totalPages)} · pick one below for actions`,
    });

  const select = new StringSelectMenuBuilder()
    .setCustomId(withComponentOwner('spl:select', botId))
    .setPlaceholder('Choose a playlist…')
    .addOptions(
      slice.map((item) => ({
        label: clip(item.name),
        description: clip(
          [
            item.owner === null ? null : `by ${item.owner}`,
            item.trackCount === null ? 'Songs you saved' : `${String(item.trackCount)} tracks`,
          ]
            .filter((bit) => bit !== null)
            .join(' · '),
        ),
        value: item.spotifyId,
      })),
    );

  const rows: ActionRowBuilder<MessageActionRowComponentBuilder>[] = [
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(select),
  ];
  if (totalPages > 1) {
    rows.push(
      new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(withComponentOwner('spl:prev', botId))
          .setEmoji('◀️')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(page === 0),
        new ButtonBuilder()
          .setCustomId(withComponentOwner('spl:next', botId))
          .setEmoji('▶️')
          .setStyle(ButtonStyle.Secondary)
          .setDisabled(page >= totalPages - 1),
      ),
    );
  }
  return { embeds: [embed], components: rows };
}

function detailView(item: UserPlaylist, botId: string) {
  const embed = new EmbedBuilder()
    .setColor(EMBED_COLOR)
    .setTitle(item.name)
    .addFields(
      ...(item.trackCount === null
        ? []
        : [{ name: 'Tracks', value: String(item.trackCount), inline: true }]),
      { name: 'Owner', value: item.owner ?? 'You', inline: true },
      {
        name: 'Visibility',
        value: item.isPublic === null ? 'Unknown' : item.isPublic ? 'Public' : 'Private',
        inline: true,
      },
    )
    .setFooter({ text: 'Play and queue resolve through your music sources, never Spotify audio.' });
  if (item.artworkUrl !== null) embed.setThumbnail(item.artworkUrl);

  const actions = new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
    new ButtonBuilder()
      .setCustomId(withComponentOwner('spl:play', botId))
      .setLabel('Play now')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(withComponentOwner('spl:queue', botId))
      .setLabel('Add to queue')
      .setStyle(ButtonStyle.Primary),
    new ButtonBuilder()
      .setCustomId(withComponentOwner('spl:import', botId))
      .setLabel('Import')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(withComponentOwner('spl:sync', botId))
      .setLabel('Sync')
      .setStyle(ButtonStyle.Secondary),
    new ButtonBuilder()
      .setCustomId(withComponentOwner('spl:back', botId))
      .setLabel('Back')
      .setStyle(ButtonStyle.Secondary),
  );
  return { embeds: [embed], components: [actions] };
}

function importReply(result: SpotifyImportResult): string {
  const count = String(result.trackCount);
  const hint = 'Play it with `/playlist play`.';
  const message = !result.changed
    ? `**${result.name}** is already up to date.`
    : result.status === 'imported'
      ? `📥 Imported **${result.name}** — ${count} track(s). ${hint}`
      : `📥 Synced **${result.name}** — ${String(result.added)} added, ${String(result.removed)} removed, ${count} track(s) now. ${hint}`;
  return result.notRead > 0
    ? `${message} ${String(result.notRead)} more song(s) were not read.`
    : message;
}

async function browsePlaylists(
  interaction: ChatInputCommandInteraction,
  client: BotClient,
  query: string | null,
): Promise<void> {
  const spotify = client.services.spotify;

  if (!spotify.isConfigured()) {
    throw new UpstreamError('Spotify is not configured on this bot.');
  }
  if (!spotify.canReadTokens()) {
    const url = dashboardSettingsUrl();
    throw new UpstreamError(
      url === null
        ? 'Spotify playlists are only available on the dashboard right now.'
        : `Spotify playlists are only available on the dashboard right now: ${url}`,
    );
  }

  const all = await spotify.listPlaylists(interaction.user.id);
  const items =
    query === null
      ? all
      : all.filter((item) => item.name.toLowerCase().includes(query.toLowerCase()));
  if (items.length === 0) {
    throw new NotFoundError(
      query === null
        ? 'No playlists on your Spotify account.'
        : `No playlists matching **${query}**.`,
    );
  }

  /**
   * Which bot is running this.
   *
   * The collector below holds the paging state in a closure, so every click
   * has to come back to this process. Command replies all go out under the
   * command application's name, so the message cannot say which bot that is —
   * the buttons carry it instead.
   */
  const botId = client.identity.label;

  let page = 0;
  let selected: UserPlaylist | null = null;
  const message = await interaction.editReply(pageView(items, page, botId));

  const collector = message.createMessageComponentCollector({ time: BROWSE_TTL_MS });

  collector.on('collect', (component) => {
    void (async () => {
      try {
        if (component.isStringSelectMenu() && baseCustomId(component.customId) === 'spl:select') {
          const [value] = component.values;
          selected = items.find((item) => item.spotifyId === value) ?? null;
          if (selected === null) return;
          if (!component.deferred && !component.replied) await component.deferUpdate();
          await component.editReply(detailView(selected, botId));
          return;
        }
        if (!component.isButton()) return;

        switch (baseCustomId(component.customId)) {
          case 'spl:prev':
          case 'spl:next': {
            page += baseCustomId(component.customId) === 'spl:next' ? 1 : -1;
            page = Math.max(0, Math.min(page, Math.ceil(items.length / PAGE_SIZE) - 1));
            if (!component.deferred && !component.replied) await component.deferUpdate();
            await component.editReply(pageView(items, page, botId));
            return;
          }
          case 'spl:back':
            selected = null;
            if (!component.deferred && !component.replied) await component.deferUpdate();
            await component.editReply(pageView(items, page, botId));
            return;
          case 'spl:import':
          case 'spl:sync': {
            if (selected === null) return;
            if (!component.deferred && !component.replied) await component.deferUpdate();
            const result = await spotify.importItem(interaction.user.id, selected);
            await component.followUp({
              ...withLeftOut(importReply(result), result.leftOut),
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          case 'spl:play':
          case 'spl:queue': {
            if (selected === null) return;
            const context = requireVoiceContext(interaction);
            if (!component.deferred && !component.replied) await component.deferUpdate();

            const requester = { id: interaction.user.id, name: interaction.user.username };
            const playNow = baseCustomId(component.customId) === 'spl:play';
            let player: GuildPlayer | undefined;
            let queuer: CollectionQueuer | undefined;
            const leftOut: LeftOutSong[] = [];

            // Songs are queued by name, page by page as Spotify sends them, so
            // the first one plays before a long playlist has finished loading.
            // The player looks for each song's audio shortly before its turn.
            const tracks = await spotify.playlistTracks(
              interaction.user.id,
              selected.spotifyId,
              getEnv().SPOTIFY_PLAYLIST_MAX_TRACKS,
              async (page, unusable) => {
                leftOut.push(...unusable);
                if (page.length === 0) return;
                player ??= await requireRouter(client).joinRoom({
                  guildId: context.guildId,
                  voiceChannelId: context.voiceChannelId,
                  textChannelId: interaction.channelId,
                  shardId: interaction.guild?.shardId ?? 0,
                });
                queuer ??= new CollectionQueuer(player);

                const isFirst = queuer.queued === 0;
                const { added, position, startedPlayback } = await queuer.add(
                  page.map((song) => pendingFromSpotify(song, requester)),
                );
                if (isFirst && added > 0 && playNow && !startedPlayback) {
                  // Something else was playing: move to the first new song.
                  await player.jumpTo(position);
                }
              },
            );
            if (tracks.length === 0 || queuer === undefined) {
              throw new NotFoundError(
                'This Spotify playlist contains no available music tracks. It may be empty or contain only unavailable tracks, local files, or podcasts.',
              );
            }

            const { queued, duplicateNote } = queuer;
            leftOut.push(...queuer.leftOut);
            await component.followUp({
              ...withLeftOut(
                queued === 0 && queuer.leftOut.length === 0
                  ? `Every song in **${selected.name}** is already in the queue.`
                  : `${playNow && queued > 0 ? '▶️ Playing' : '➕ Queued'} **${String(queued)}** song(s) from **${selected.name}**.${duplicateNote}`,
                leftOut,
              ),
              flags: MessageFlags.Ephemeral,
            });
            return;
          }
          default:
        }
      } catch (error) {
        client.logger.error({ err: error }, 'Spotify playlist action failed');
        await component
          .followUp({
            content: `Spotify playlist action failed: ${userErrorMessage(error)}`,
            flags: MessageFlags.Ephemeral,
          })
          .catch(() => undefined);
      }
    })();
  });

  collector.on('end', () => {
    void interaction.editReply({ components: [] }).catch(() => undefined);
  });
}

export default defineCommand({
  data: new SlashCommandBuilder()
    .setName('spotify')
    .setDescription('Link Spotify and browse your playlists.')
    .addSubcommand((sub) =>
      sub.setName('connect').setDescription('Link your Spotify account (via the dashboard).'),
    )
    .addSubcommand((sub) =>
      sub.setName('disconnect').setDescription('Unlink your Spotify account.'),
    )
    .addSubcommand((sub) => sub.setName('status').setDescription('Your Spotify link status.'))
    .addSubcommand((sub) =>
      sub
        .setName('playlists')
        .setDescription('Browse your Spotify playlists: play, queue or import them.')
        .addStringOption((option) =>
          option.setName('query').setDescription('Filter playlists by name').setMaxLength(100),
        ),
    ),
  category: 'music',
  guildOnly: true,
  cooldownSeconds: 3,

  async execute({ interaction }) {
    const client = interaction.client as BotClient;
    const spotify = client.services.spotify;
    const subcommand = interaction.options.getSubcommand(true);

    if (subcommand === 'connect') {
      const account = await spotify.status(interaction.user.id);
      if (account !== null) {
        await interaction.editReply({
          content: `Already linked as **${account.displayName ?? account.spotifyId}** — \`/spotify playlists\` is ready.`,
        });
        return;
      }
      const url = dashboardSettingsUrl();
      const row =
        url === null
          ? []
          : [
              new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
                new ButtonBuilder()
                  .setLabel('Connect Spotify')
                  .setStyle(ButtonStyle.Link)
                  .setURL(url),
              ),
            ];
      await interaction.editReply({
        content:
          'Linking happens on the dashboard (Spotify needs a browser sign-in): open **Settings → Spotify** and press Connect. Your playlists then work here too.',
        components: row,
      });
      return;
    }

    if (subcommand === 'disconnect') {
      const removed = await spotify.disconnect(interaction.user.id);
      if (!removed) throw new NotFoundError('No Spotify account is linked.');
      await interaction.editReply({ content: '🔌 Spotify unlinked.' });
      return;
    }

    if (subcommand === 'status') {
      const account = await spotify.status(interaction.user.id);
      if (account === null) {
        await interaction.editReply({
          content: 'Not linked. Run `/spotify connect` to get started.',
        });
        return;
      }
      const embed = new EmbedBuilder()
        .setColor(EMBED_COLOR)
        .setTitle('Spotify — linked')
        .addFields(
          { name: 'Account', value: account.displayName ?? account.spotifyId, inline: true },
          { name: 'Country', value: account.country ?? '—', inline: true },
          {
            name: 'Linked',
            value: `<t:${String(Math.floor(account.createdAt.getTime() / 1000))}:R>`,
            inline: true,
          },
          {
            name: 'Scopes',
            value: account.scopes
              .split(' ')
              .map((s) => `\`${s}\``)
              .join(' '),
          },
        );
      await interaction.editReply({ embeds: [embed] });
      return;
    }

    // playlists
    await browsePlaylists(interaction, client, interaction.options.getString('query'));
  },
});
