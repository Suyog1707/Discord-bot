import type { AutoplayEngine } from './autoplay.js';
import type { TrackSeed } from './recommender.js';
import type { RoomRef } from './room.js';

export interface WarmupDeps {
  readonly engine: Pick<AutoplayEngine, 'prefetch'>;
  /** The player's LIVE autoplay flag — /autoplay and the dashboard flip it at runtime. */
  readonly isAutoplayEnabled: () => boolean;
  readonly roomOf: () => RoomRef | undefined;
  readonly loadSeeds: () => Promise<readonly TrackSeed[]>;
}

/**
 * Warm the autoplay buffer when a track starts — only while autoplay is on.
 *
 * With autoplay off nothing ever drains the buffer, so the warm-up would burn a
 * full candidate generation per track (and log AUTOPLAY_PLAN lines that made a
 * disabled guild look like it was running autoplay). The flag is checked again
 * after the async history read, because autoplay can be switched off while it
 * runs. Never throws: a failed warm-up just means the next take generates
 * synchronously.
 */
export async function warmAutoplayBuffer(deps: WarmupDeps): Promise<void> {
  if (!deps.isAutoplayEnabled()) return;
  try {
    const seeds = await deps.loadSeeds();
    const room = deps.roomOf();
    if (seeds.length > 0 && room !== undefined && deps.isAutoplayEnabled()) {
      deps.engine.prefetch(room, seeds);
    }
  } catch {
    // Best-effort by design.
  }
}
