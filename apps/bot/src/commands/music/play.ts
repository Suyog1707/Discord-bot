/** `/play` — resolve a URL or search query and queue the result. */
import { EmbedBuilder, MessageFlags, PermissionFlagsBits } from 'discord.js';
import { toAutocompleteChoices, userErrorMessage } from '@discord-music/shared';
import { LoadType } from 'shoukaku';

import { isSoundcloudEnabled } from '../../config/env.js';
import type { BotClient } from '../../core/bot-client.js';
import { defineCommand, SlashCommandBuilder } from '../../core/command.js';
import { routedReceiptOf } from '../../core/routed-interactions.js';
import { CollectionQueuer } from '../../music/collection-queuer.js';
import type { IntentResult } from '../../music/intent.js';
import { withLeftOut } from '../../music/left-out.js';
import type { ResolveResult } from '../../music/music-manager.js';
import { playTimeline } from '../../music/play-timeline.js';
import { getResolutionSettings } from '../../music/resolution-settings.js';
import { isSpotifyConfigured, searchSpotifySuggestions } from '../../music/spotify-resolver.js';
import { formatTrackDuration, trackLink, type QueuedTrack } from '../../music/track.js';
import { requireMusic, requireRouter, requireVoiceContext } from '../../music/voice-context.js';

/** Discord caps choice names and values at 100 characters. */
function clip(value: string, max = 100): string {
  return value.length <= max ? value : `${value.slice(0, max - 1)}…`;
}

/**
 * Suggestion cache.
 *
 * Autocomplete fires on every keystroke, so a typed query hits Lavalink once
 * per character — searches that compete with real playback resolution for the
 * same node. Prefixes of the same phrase repeat constantly while typing, so a
 * short-lived cache removes most of that traffic.
 */
const SUGGESTION_TTL_MS = 60_000;

/**
 * How long the timeline waits for each of its two marks: Lavalink's track-start
 * event and the first audio actually flowing. Past this the line is written
 * without the missing mark — a song that takes longer than this to start is its
 * own log line already.
 */
const AUDIO_START_WAIT_MS = 15_000;
const SUGGESTION_MAX_ENTRIES = 500;
const suggestionCache = new Map<
  string,
  { choices: { name: string; value: string }[]; expiresAt: number }
>();

function cachedSuggestions(query: string): { name: string; value: string }[] | null {
  const hit = suggestionCache.get(query);
  if (hit === undefined) return null;
  if (hit.expiresAt <= Date.now()) {
    suggestionCache.delete(query);
    return null;
  }
  return hit.choices;
}

function cacheSuggestions(query: string, choices: { name: string; value: string }[]): void {
  if (suggestionCache.size >= SUGGESTION_MAX_ENTRIES) {
    const oldest = suggestionCache.keys().next();
    if (!(oldest.done ?? false)) suggestionCache.delete(oldest.value);
  }
  suggestionCache.set(query, { choices, expiresAt: Date.now() + SUGGESTION_TTL_MS });
}

/**
 * The `source` choices on offer.
 *
 * SoundCloud is listed only when `SOUNDCLOUD_ENABLED` is on: with it off,
 * picking it can only ever be refused. Evaluated when the command definition
 * is built (at load), so changing the flag takes a restart, which is also what
 * re-registering the command with Discord needs.
 */
export function sourceChoices(): { name: string; value: string }[] {
  const choices = [{ name: 'YouTube', value: 'youtube' }];
  if (isSoundcloudEnabled()) choices.push({ name: 'SoundCloud', value: 'soundcloud' });
  return choices;
}

const PROVIDER_LABELS: Record<string, string> = { youtube: 'YouTube', soundcloud: 'SoundCloud' };

/**
 * The `source` option's description, built from the real provider order so it
 * cannot drift from what `auto` actually does (it once hardcoded a default that
 * no longer matched, and Discord kept showing the stale registered text).
 * Pure: pass `getResolutionSettings().order`, which already drops SoundCloud
 * while it is disabled. Clipped to Discord's 100-character limit.
 */
export function describeSourceOption(order: readonly string[]): string {
  const names = order.map((provider) => PROVIDER_LABELS[provider] ?? provider);
  const fallback = names.length > 0 ? names.join(', then ') : 'YouTube';
  return clip(`Pin playback to one provider (default: ${fallback})`);
}

/** {@link describeSourceOption} for the live settings; evaluated at load like {@link sourceChoices}. */
export function sourceOptionDescription(): string {
  return describeSourceOption(getResolutionSettings().order);
}

/** The heading and text of a playlist's card, from what has actually been queued. */
function playlistCard(state: {
  readonly name: string;
  readonly queuer: CollectionQueuer;
  readonly startedPlayback: boolean;
  readonly insertNext: boolean;
  /** Only the first songs honour `insertNext` when more are added afterwards. */
  readonly hasBackground: boolean;
  /** Some songs of the playlist could not be used at all. */
  readonly unplayable: boolean;
  /** `adding` while background work runs; `failed` when it could not finish. */
  readonly progress: 'adding' | 'done' | 'failed';
}): { author: string; description: string } {
  const { queued, duplicates, leftOut } = state.queuer;
  const count = `${String(queued)} track(s)`;
  const upNext = state.insertNext && !state.hasBackground ? ' (up next)' : '';

  let detail: string;
  let emptyAuthor = 'Playlist not queued';
  if (state.progress === 'adding') {
    emptyAuthor = 'Adding playlist';
    detail = 'the rest is being added to the queue…';
  } else if (state.progress === 'failed') {
    detail = `${count} queued. Not all of the songs could be queued.`;
  } else if (queued > 0) {
    detail = `${count}${upNext}`;
  } else if (leftOut.length > 0) {
    detail = 'no songs were added because the queue is full.';
  } else if (duplicates > 0) {
    emptyAuthor = 'Already in the queue';
    detail = `every ${state.unplayable ? 'playable ' : ''}song in it is already in the queue.`;
  } else {
    detail = count;
  }

  let author = emptyAuthor;
  if (queued > 0) author = state.startedPlayback ? 'Now playing playlist' : 'Queued playlist';
  return { author, description: `**${state.name}** — ${detail}` };
}

export default defineCommand({
  data: new SlashCommandBuilder()
    .setName('play')
    .setDescription('Play a track or playlist, or add it to the queue.')
    .addStringOption((option) =>
      option
        .setName('query')
        .setDescription('A URL (Spotify, YouTube, SoundCloud, Apple Music) or a search term')
        .setRequired(true)
        .setAutocomplete(true)
        .setMaxLength(500),
    )
    .addStringOption((option) =>
      option
        .setName('source')
        .setDescription(sourceOptionDescription())
        .addChoices(...sourceChoices()),
    )
    .addBooleanOption((option) =>
      option.setName('next').setDescription('Insert at the front of the queue'),
    ),
  category: 'music',
  guildOnly: true,
  cooldownSeconds: 2,
  botPermissions: [PermissionFlagsBits.Connect, PermissionFlagsBits.Speak],
  // Acknowledged by the dispatcher before guards run: the cooldown (Redis) and
  // DJ (Postgres) checks are remote, and deferring after them is what let the
  // three-second window lapse and invalidate the interaction.
  deferral: 'public',

  /**
   * Search-as-you-type suggestions. URLs pass through untouched (suggesting
   * against them is noise), short inputs wait for more letters, and any
   * lookup hiccup degrades to "no suggestions" — the command still accepts
   * free text, so autocomplete failing costs nothing.
   *
   * Spotify is the canonical catalogue, so suggestions come from the same
   * ranked Spotify search the command itself uses, with the Spotify URL as
   * the value. This matters more than it looks: a suggestion's value is what
   * actually gets played, and when these were YouTube search results, every
   * tapped suggestion silently bypassed the Spotify-first pipeline — YouTube
   * search, YouTube link, no Spotify identity anywhere.
   */
  async autocomplete({ interaction }) {
    const client = interaction.client as BotClient;
    const query = interaction.options.getFocused().trim();

    if (query.length < 3 || /^https?:\/\//iu.test(query)) {
      await interaction.respond([]);
      return;
    }

    const cached = cachedSuggestions(query);
    if (cached !== null) {
      await interaction.respond(cached);
      return;
    }

    if (isSpotifyConfigured()) {
      const suggestions = toAutocompleteChoices(await searchSpotifySuggestions(query));
      // Cached even when empty — a query Spotify cannot answer would otherwise
      // re-query on every keystroke. No YouTube fallback here: suggesting
      // provider URLs is how tapped suggestions escaped the Spotify catalogue.
      cacheSuggestions(query, suggestions);
      await interaction.respond(suggestions);
      return;
    }

    const node = client.music?.shoukaku.getIdealNode();
    if (node === undefined) {
      await interaction.respond([]);
      return;
    }

    const response = await node.rest.resolve(`ytsearch:${query}`);
    if (response?.loadType !== LoadType.SEARCH) {
      await interaction.respond([]);
      return;
    }

    const suggestions = response.data
      .flatMap((track) => {
        const uri = track.info.uri;
        if (uri == null || uri.length > 100) return [];
        return [
          {
            name: clip(`${track.info.title} — ${track.info.author}`),
            // The URI as the value makes the eventual /play resolve exact.
            value: uri,
          },
        ];
      })
      .slice(0, 10);
    cacheSuggestions(query, suggestions);
    await interaction.respond(suggestions);
  },

  async execute({ interaction }) {
    const executeAt = Date.now();
    const client = interaction.client as BotClient;
    const music = requireMusic(client);
    const context = requireVoiceContext(interaction);
    const receipt = routedReceiptOf(interaction);

    // Already acknowledged by the dispatcher (`deferral: 'public'`), so every
    // response below is an editReply/followUp.

    const query = interaction.options.getString('query', true);
    // No explicit source means 'auto': Spotify is the canonical catalogue for
    // free text, with YouTube as the search fallback. Choosing a source keeps
    // the old direct-provider behaviour.
    const source =
      (interaction.options.getString('source') as 'youtube' | 'soundcloud' | null) ?? 'auto';
    const insertNext = interaction.options.getBoolean('next') ?? false;

    // Whether the bot was already in voice decides how a failed lookup is
    // cleaned up below — check before the join can create a player.
    const router = requireRouter(client);
    // The caller's OWN room — another channel in this server being busy
    // says nothing about whether this one was already connected.
    const alreadyConnected =
      router.playerFor(context.guildId, context.voiceChannelId) !== undefined;

    // Track lookup and joining voice are independent — the gateway round-trip
    // for the voice connection is dead time if it waits for the search.
    const marks: { joinStartedAt?: number; joinedAt?: number; resolvedAt?: number } = {};
    const resolving = music
      .resolve(
        query,
        {
          id: interaction.user.id,
          name:
            interaction.member !== null && 'displayName' in interaction.member
              ? interaction.member.displayName
              : interaction.user.username,
        },
        source,
      )
      .then((resolved) => {
        marks.resolvedAt = Date.now();
        return resolved;
      });
    const joining = router
      .openRoom({
        guildId: context.guildId,
        voiceChannelId: context.voiceChannelId,
        textChannelId: interaction.channelId,
        shardId: interaction.guild?.shardId ?? 0,
        // Only when the router chose for the channel this bot sees the caller
        // in. If the two disagree, the room router decides afresh.
        routed: receipt?.voiceChannelId === context.voiceChannelId,
        onJoinStarted: () => {
          marks.joinStartedAt = Date.now();
        },
      })
      .then((opened) => {
        marks.joinedAt = Date.now();
        return opened;
      });
    // Awaited below; this only stops a join failure from surfacing as an
    // unhandled rejection while the lookup is still running.
    joining.catch(() => undefined);

    let result: ResolveResult;
    try {
      result = await resolving;
    } catch (error) {
      // The join was racing the lookup, so a query that resolved to nothing
      // must not leave the bot parked in a channel it entered for this command.
      if (!alreadyConnected) {
        void joining
          .then(async (room) => {
            const player = room.local?.player;
            if (player !== undefined && !player.isPlaying && player.queue.tracks.length === 0) {
              await room.local?.music.destroyPlayer(context.guildId);
            }
          })
          .catch(() => undefined);
      }
      throw error;
    }

    const room = await joining;
    // Subscribed before the play request goes out: Lavalink's start event can
    // beat the REST reply that acknowledges the request.
    const audioStarted = room.local?.player.whenTrackStarts(AUDIO_START_WAIT_MS);

    /**
     * Queue the tracks wherever the room turned out to be.
     *
     * Resolution above is bot-agnostic — it asks Lavalink, not Discord — so it
     * runs here whichever container ends up playing, and only the finished
     * tracks cross the wire. One round trip, not one per track.
     */
    const queue = async (tracks: readonly QueuedTrack[], next: boolean) =>
      router.runIntent({
        action: 'enqueue',
        guildId: context.guildId,
        voiceChannelId: context.voiceChannelId,
        issuedBy: interaction.user.id,
        tracks,
        next,
      });

    // A playlist or album adds only what is not queued yet. A single song is
    // always added: asking for it again is how a listener repeats it.
    const queuer =
      result.playlistName === null || room.local === undefined
        ? undefined
        : new CollectionQueuer(room.local.player);
    const queueCollection = async (
      into: CollectionQueuer,
      local: NonNullable<typeof room.local>,
    ): Promise<IntentResult> => {
      const { startedPlayback } = await into.add(result.tracks, { next: insertNext });
      return {
        kind: 'enqueued',
        startedPlayback,
        upcomingCount: local.player.queue.upcoming.length,
        resumed: local.music.takeResumeNotice(context.guildId),
      };
    };
    const queued =
      queuer === undefined || room.local === undefined
        ? await queue(result.tracks, insertNext)
        : await queueCollection(queuer, room.local);
    if (queued.kind === 'error') {
      await interaction.editReply({ content: queued.message });
      return;
    }
    if (queued.kind !== 'enqueued') return;

    const playRequestedAt = Date.now();
    const startedPlayback = queued.startedPlayback;
    const logTimeline = (
      trackStartAt: number | undefined,
      firstAudioAt: number | undefined,
    ): void => {
      client.logger.info(
        {
          event: 'PLAY_TIMELINE',
          guildId: context.guildId,
          botId: room.botId,
          routed: receipt !== undefined,
          alreadyConnected,
          startedPlayback,
          ...playTimeline({
            interactionId: interaction.id,
            routedAt: receipt?.routedAt,
            pickedUpAt: receipt?.pickedUpAt,
            executeAt,
            ...marks,
            playRequestedAt,
            trackStartAt,
            firstAudioAt,
          }),
        },
        '/play timeline',
      );
    };
    if (startedPlayback && audioStarted !== undefined) {
      // One poll loop per /play that started playback; the reply never waits.
      const firstAudio = room.local?.player.whenAudioFlows({ timeoutMs: AUDIO_START_WAIT_MS });
      void Promise.all([audioStarted, firstAudio])
        .then(([trackStartAt, firstAudioAt]) => {
          logTimeline(trackStartAt, firstAudioAt);
        })
        .catch(() => undefined);
    } else {
      logTimeline(undefined, undefined);
    }

    const [first] = result.tracks;
    if (first === undefined) return; // resolve() already threw on empty results

    const embed = new EmbedBuilder().setColor(0x5865f2);

    if (result.playlistName !== null) {
      const card =
        queuer === undefined
          ? {
              author: queued.startedPlayback ? 'Now playing playlist' : 'Queued playlist',
              description:
                `**${result.playlistName}** — ` +
                (result.background === undefined
                  ? `${String(result.tracks.length)} track(s)`
                  : 'the rest is being added to the queue…') +
                (insertNext ? ' (up next)' : ''),
            }
          : playlistCard({
              name: result.playlistName,
              queuer,
              startedPlayback: queued.startedPlayback,
              insertNext,
              hasBackground: result.background !== undefined,
              unplayable: (result.leftOut?.length ?? 0) > 0,
              progress: result.background === undefined ? 'done' : 'adding',
            });
      embed.setAuthor({ name: card.author }).setDescription(card.description);

      // Without this the playlist just arrives short and looks like tracks were
      // dropped. Spotify hands an unauthorised client one 100-track page and
      // ignores every request for the next one, so the shortfall is not
      // something the bot can page around — only the user's own Spotify
      // authorisation lifts it.
      if (result.truncated === true) {
        embed.addFields({
          name: 'Only part of this playlist',
          value:
            'Spotify only shares the first 100 tracks of a playlist with apps that ' +
            'are not connected to your account. Run `/spotify connect` and queue it ' +
            'again to get the whole thing.',
        });
      }
    } else {
      embed
        .setAuthor({ name: queued.startedPlayback ? 'Now playing' : 'Added to queue' })
        .setDescription(`${trackLink(first)} — ${first.author}`)
        .addFields({ name: 'Duration', value: formatTrackDuration(first), inline: true });
      if (!queued.startedPlayback) {
        embed.addFields({
          name: 'Position',
          value: insertNext ? 'Up next' : `#${String(queued.upcomingCount)}`,
          inline: true,
        });
      }
      if (first.artworkUrl !== null) embed.setThumbnail(first.artworkUrl);
    }

    // Entering a channel brings back the queue it was left with. Said out
    // loud, because a request that lands behind eleven songs nobody just
    // asked for reads as a bug otherwise.
    const resumed = queued.resumed;
    if (resumed !== null) {
      embed.addFields({
        name: 'Picked up where this channel left off',
        value:
          `Restored ${String(resumed.trackCount)} track${resumed.trackCount === 1 ? '' : 's'} ` +
          `saved in <#${resumed.voiceChannelId}>. Use \`/stop\` to clear it.`,
      });
    }

    // Which bot answered matters when a server has several: the controls are on
    // that bot's message, in that channel, and nowhere else.
    if (room.local === undefined) embed.setFooter({ text: `Playing through ${room.botId}.` });

    const replied = interaction.editReply({ embeds: [embed] });

    if (queuer !== undefined) {
      const { playlistName } = result;
      // Whatever follows waits for the card: the background work can finish
      // first, and a follow-up sent before the reply would take its place.
      const shown = replied.then(
        () => undefined,
        () => undefined,
      );
      /** Replace "being added" on the card with how the background work ended. */
      const finishCard = async (progress: 'done' | 'failed'): Promise<void> => {
        if (result.background === undefined || playlistName === null) return;
        const card = playlistCard({
          name: playlistName,
          queuer,
          startedPlayback: queued.startedPlayback,
          insertNext,
          hasBackground: true,
          // Read now: the background work fills the list as it goes.
          unplayable: (result.leftOut?.length ?? 0) > 0,
          progress,
        });
        const final = EmbedBuilder.from(embed)
          .setAuthor({ name: card.author })
          .setDescription(card.description);
        try {
          await interaction.editReply({ embeds: [final] });
        } catch (error) {
          client.logger.warn({ err: error }, 'Updating the playlist card failed');
        }
      };
      // The rest is queued by name at once; the player looks for each song's
      // audio shortly before its turn.
      const rest =
        result.background?.run(async (tracks) => {
          await queuer.add(tracks);
        }) ?? Promise.resolve();
      void rest
        .then(
          async () => {
            await shown;
            await finishCard('done');
            const leftOut = [...(result.leftOut ?? []), ...queuer.leftOut];
            await interaction.followUp({
              ...withLeftOut(
                queuer.queued === 0 && queuer.leftOut.length === 0
                  ? 'Every song in it is already in the queue.'
                  : `Queued **${String(queuer.queued)}** song(s).${queuer.duplicateNote}`,
                leftOut,
              ),
              flags: MessageFlags.Ephemeral,
            });
          },
          async (error: unknown) => {
            client.logger.warn({ err: error }, 'Queueing the rest of a Spotify playlist failed');
            await shown;
            await finishCard('failed');
            await interaction.followUp({
              content: `Not all of the songs could be queued: ${userErrorMessage(error)}`,
              flags: MessageFlags.Ephemeral,
            });
          },
        )
        .catch((error: unknown) => {
          client.logger.warn({ err: error }, 'Reporting on a queued playlist failed');
        });
    }

    await replied;
  },
});
