import { describe, expect, it, vi } from 'vitest';

import { IdleTrimmer } from './idle-trim.js';

function harness(idleAfterMs = 1_000) {
  let now = 0;
  const trim = vi.fn(() => 7);
  const onTrim = vi.fn();
  const trimmer = new IdleTrimmer({ idleAfterMs, trim, onTrim, now: () => now });
  return {
    trimmer,
    trim,
    onTrim,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('IdleTrimmer', () => {
  it('trims once the bot has had no rooms for the idle period', () => {
    const h = harness();
    h.advance(999);
    h.trimmer.tick(0);
    expect(h.trim).not.toHaveBeenCalled();

    h.advance(1);
    h.trimmer.tick(0);
    expect(h.trim).toHaveBeenCalledTimes(1);
    expect(h.onTrim).toHaveBeenCalledWith(7);
  });

  it('trims only once per idle spell', () => {
    const h = harness();
    h.advance(5_000);
    h.trimmer.tick(0);
    h.advance(5_000);
    h.trimmer.tick(0);
    expect(h.trim).toHaveBeenCalledTimes(1);
  });

  it('never trims while a room exists', () => {
    const h = harness();
    for (let i = 0; i < 10; i += 1) {
      h.advance(5_000);
      h.trimmer.tick(1);
    }
    expect(h.trim).not.toHaveBeenCalled();
  });

  it('starts the idle clock again after a session ends', () => {
    const h = harness();
    h.advance(5_000);
    h.trimmer.tick(0);
    expect(h.trim).toHaveBeenCalledTimes(1);

    h.trimmer.tick(2);
    h.advance(100);
    h.trimmer.tick(0); // the room just closed: idle from here
    h.advance(999);
    h.trimmer.tick(0);
    expect(h.trim).toHaveBeenCalledTimes(1);

    h.advance(1);
    h.trimmer.tick(0);
    expect(h.trim).toHaveBeenCalledTimes(2);
  });
});
