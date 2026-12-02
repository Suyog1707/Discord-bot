import { describe, expect, it, vi } from 'vitest';

import { warmAutoplayBuffer } from './autoplay-warmup.js';
import { roomRefOf } from './room.js';

const ROOM = roomRefOf('guild', 'vc-1');
const SEEDS = [{ title: 'Song', artist: 'Artist' }];

function deps(enabled: () => boolean) {
  const prefetch = vi.fn();
  const loadSeeds = vi.fn(() => Promise.resolve(SEEDS));
  return {
    prefetch,
    loadSeeds,
    args: {
      engine: { prefetch },
      isAutoplayEnabled: enabled,
      roomOf: () => ROOM,
      loadSeeds,
    },
  };
}

describe('warmAutoplayBuffer', () => {
  it('does nothing while autoplay is disabled', async () => {
    const d = deps(() => false);
    await warmAutoplayBuffer(d.args);
    expect(d.loadSeeds).not.toHaveBeenCalled();
    expect(d.prefetch).not.toHaveBeenCalled();
  });

  it('prefetches while autoplay is enabled', async () => {
    const d = deps(() => true);
    await warmAutoplayBuffer(d.args);
    expect(d.prefetch).toHaveBeenCalledWith(ROOM, SEEDS);
  });

  it('skips the prefetch when autoplay is switched off during the history read', async () => {
    let enabled = true;
    const d = deps(() => enabled);
    d.loadSeeds.mockImplementation(() => {
      enabled = false;
      return Promise.resolve(SEEDS);
    });
    await warmAutoplayBuffer(d.args);
    expect(d.prefetch).not.toHaveBeenCalled();
  });

  it('swallows a failed seed read', async () => {
    const d = deps(() => true);
    d.loadSeeds.mockRejectedValue(new Error('db down'));
    await expect(warmAutoplayBuffer(d.args)).resolves.toBeUndefined();
    expect(d.prefetch).not.toHaveBeenCalled();
  });
});
