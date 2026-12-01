/**
 * Warms Lavalink's YouTube cipher path.
 *
 * After Lavalink or its yt-cipher sidecar restarts, the first YouTube track
 * spends ~1.4 s in the remote cipher manager (yt-cipher fetches and solves the
 * player script); later tracks take ~12 ms. A warm-up run starts one real
 * track on a throwaway player over the node's existing REST session, so the
 * stream URL is resolved once, silently. There is no voice connection, so no
 * audio is ever sent, and the fake player never reaches the rest of the bot
 * (Shoukaku drops events for guilds it has no player for).
 */
import { Constants } from 'shoukaku';

import type { Logger } from '../lib/logger.js';
import { isSoundcloudSearchIdentifier } from './soundcloud.js';

/**
 * Discord snowflakes encode the creation time in the top 42 bits. Any id below
 * 2^22 has timestamp 0, i.e. the Discord epoch (2015-01-01), before any guild
 * could exist, so it can never collide with a real guild. Lavalink parses
 * guild ids as longs, so '1' is valid.
 */
export const WARMUP_GUILD_ID = '1';

/**
 * Lavalink emits no event for "stream URL resolved" (TrackStartEvent fires
 * before loading), so the player is held for a fixed window.
 */
export const WARMUP_HOLD_MS = 8_000;

/** Pause between node-ready and the run, so Lavalink can finish settling. */
export const NODE_READY_DELAY_MS = 3_000;

export type WarmupReason = 'node-ready' | 'periodic';
export type WarmupOutcome = 'held' | 'track-exception' | 'track-end' | 'track-stuck';

interface WarmupTrack {
  encoded: string;
}

interface WarmupLoadResult {
  loadType?: string;
  data?: unknown;
}

export interface WarmupNode {
  state: Constants.State;
  rest: {
    resolve(identifier: string): Promise<WarmupLoadResult | undefined>;
    updatePlayer(options: {
      guildId: string;
      noReplace?: boolean;
      playerOptions: { track: { encoded: string } };
    }): Promise<unknown>;
    destroyPlayer(guildId: string): Promise<unknown>;
  };
}

export interface WarmupShoukaku {
  on(event: 'ready', listener: (...args: [string, boolean, boolean]) => void): unknown;
  on(event: 'raw', listener: (name: string, json: unknown) => void): unknown;
  off(event: 'ready', listener: (...args: [string, boolean, boolean]) => void): unknown;
  off(event: 'raw', listener: (name: string, json: unknown) => void): unknown;
  nodes: { get(name: string): WarmupNode | undefined };
}

export interface CipherWarmupOptions {
  shoukaku: WarmupShoukaku;
  nodeName: string;
  /** Direct watch URL (not a search). */
  identifier: string;
  /** 0 disables the periodic re-warm. */
  intervalMs: number;
  /**
   * Whether SoundCloud search is allowed (`SOUNDCLOUD_ENABLED`). The warm-up
   * identifier is operator-configured and the env schema accepts any URL-ish
   * string, so `scsearch:foo` could get through; while this is false (the
   * default) such an identifier is skipped rather than sent to Lavalink.
   */
  soundcloudEnabled?: boolean;
  logger: Pick<Logger, 'debug' | 'info' | 'warn'>;
  holdMs?: number;
  readyDelayMs?: number;
}

type ReadyListener = (...args: [string, boolean, boolean]) => void;

function pickTrack(result: WarmupLoadResult | undefined): WarmupTrack | undefined {
  if (result === undefined) return undefined;
  const { loadType, data } = result;
  const candidate =
    loadType === 'track'
      ? data
      : loadType === 'search'
        ? (data as unknown[] | undefined)?.[0]
        : loadType === 'playlist'
          ? (data as { tracks?: unknown[] } | undefined)?.tracks?.[0]
          : undefined;
  const encoded = (candidate as { encoded?: unknown } | undefined)?.encoded;
  return typeof encoded === 'string' ? { encoded } : undefined;
}

export class CipherWarmup {
  readonly #opts: CipherWarmupOptions;
  readonly #holdMs: number;
  readonly #readyDelayMs: number;
  #warnedSoundcloud = false;
  #running = false;
  #stopped = false;
  #started = false;
  #delayTimer: NodeJS.Timeout | undefined;
  #interval: NodeJS.Timeout | undefined;

  readonly #onReady: ReadyListener = (name, lavalinkResumed) => {
    if (this.#stopped || name !== this.#opts.nodeName) return;
    if (lavalinkResumed) {
      this.#opts.logger.debug(
        { node: name },
        'Lavalink resumed its session; skipping YouTube cipher warm-up',
      );
      return;
    }
    if (this.#delayTimer !== undefined) return;
    this.#delayTimer = setTimeout(() => {
      this.#delayTimer = undefined;
      void this.run('node-ready');
    }, this.#readyDelayMs);
    this.#delayTimer.unref();
  };

  constructor(opts: CipherWarmupOptions) {
    this.#opts = opts;
    this.#holdMs = opts.holdMs ?? WARMUP_HOLD_MS;
    this.#readyDelayMs = opts.readyDelayMs ?? NODE_READY_DELAY_MS;
  }

  start(): void {
    if (this.#stopped || this.#started) return;
    this.#started = true;
    this.#opts.shoukaku.on('ready', this.#onReady);
    if (this.#opts.intervalMs > 0) {
      this.#interval = setInterval(() => {
        void this.run('periodic');
      }, this.#opts.intervalMs);
      this.#interval.unref();
    }
  }

  stop(): void {
    this.#stopped = true;
    if (this.#delayTimer !== undefined) clearTimeout(this.#delayTimer);
    this.#delayTimer = undefined;
    if (this.#interval !== undefined) clearInterval(this.#interval);
    this.#interval = undefined;
    if (this.#started) this.#opts.shoukaku.off('ready', this.#onReady);
  }

  /** One warm-up run. Never rejects; resolves after the player is cleaned up. */
  async run(reason: WarmupReason): Promise<void> {
    const { logger } = this.#opts;
    if (this.#stopped) return;
    if (this.#running) {
      logger.debug({ reason }, 'YouTube cipher warm-up already running; skipping');
      return;
    }
    if (
      isSoundcloudSearchIdentifier(this.#opts.identifier) &&
      this.#opts.soundcloudEnabled !== true
    ) {
      if (!this.#warnedSoundcloud) {
        this.#warnedSoundcloud = true;
        logger.warn(
          { identifier: this.#opts.identifier },
          'YouTube cipher warm-up identifier is a scsearch: query while SoundCloud is disabled; skipping',
        );
      }
      return;
    }
    this.#running = true;
    const startedAt = Date.now();
    let node: WarmupNode | undefined;
    let playerAttempted = false;
    let rawListener: ((name: string, json: unknown) => void) | undefined;
    try {
      node = this.#opts.shoukaku.nodes.get(this.#opts.nodeName);
      if (node?.state !== Constants.State.CONNECTED) {
        logger.debug({ reason }, 'Lavalink node not connected; skipping YouTube cipher warm-up');
        return;
      }
      logger.debug({ reason }, 'YouTube cipher warm-up starting');

      const result = await node.rest.resolve(this.#opts.identifier);
      const track = pickTrack(result);
      if (track === undefined) {
        logger.warn(
          { reason, loadType: result?.loadType },
          'YouTube cipher warm-up could not load its track',
        );
        return;
      }
      const loadMs = Date.now() - startedAt;

      let finish: (outcome: WarmupOutcome) => void = () => undefined;
      const outcomePromise = new Promise<WarmupOutcome>((resolve) => {
        finish = resolve;
      });
      rawListener = (_name, json) => {
        const event = json as
          { op?: string; guildId?: string; type?: string; exception?: unknown } | undefined;
        if (event?.op !== 'event' || event.guildId !== WARMUP_GUILD_ID) return;
        if (event.type === 'TrackExceptionEvent') {
          logger.warn(
            { reason, exception: event.exception },
            'YouTube cipher warm-up track failed',
          );
          finish('track-exception');
        } else if (event.type === 'TrackStuckEvent') {
          logger.warn({ reason }, 'YouTube cipher warm-up track got stuck');
          finish('track-stuck');
        } else if (event.type === 'TrackEndEvent') {
          logger.debug({ reason }, 'YouTube cipher warm-up track ended');
          finish('track-end');
        }
      };
      this.#opts.shoukaku.on('raw', rawListener);

      playerAttempted = true;
      await node.rest.updatePlayer({
        guildId: WARMUP_GUILD_ID,
        noReplace: false,
        playerOptions: { track: { encoded: track.encoded } },
      });

      let holdTimer: NodeJS.Timeout | undefined;
      const held = new Promise<WarmupOutcome>((resolve) => {
        holdTimer = setTimeout(() => {
          resolve('held');
        }, this.#holdMs);
        holdTimer.unref();
      });
      const outcome = await Promise.race([outcomePromise, held]);
      if (holdTimer !== undefined) clearTimeout(holdTimer);

      logger.info(
        { reason, outcome, loadMs, totalMs: Date.now() - startedAt },
        'YouTube cipher warm-up finished',
      );
    } catch (err) {
      logger.warn({ reason, err }, 'YouTube cipher warm-up failed');
    } finally {
      if (rawListener !== undefined) this.#opts.shoukaku.off('raw', rawListener);
      if (playerAttempted && node !== undefined) {
        try {
          await node.rest.destroyPlayer(WARMUP_GUILD_ID);
        } catch (err) {
          logger.debug({ err }, 'YouTube cipher warm-up could not destroy its player');
        }
      }
      this.#running = false;
    }
  }
}
