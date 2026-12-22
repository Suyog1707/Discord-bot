import { describe, expect, it } from 'vitest';

import { mutedColor } from './song-tone';

const fill = (...rgb: number[]) =>
  new Uint8ClampedArray(Array.from({ length: 16 }, () => [...rgb, 255]).flat());

describe('mutedColor', () => {
  it('keeps the hue but caps a loud cover', () => {
    expect(mutedColor(fill(255, 0, 0))).toBe('hsl(0 36% 38%)');
    expect(mutedColor(fill(0, 0, 255))).toBe('hsl(240 36% 38%)');
  });

  it('has no colour for a grey cover or no pixels', () => {
    expect(mutedColor(fill(120, 120, 120))).toBeNull();
    expect(mutedColor(new Uint8ClampedArray())).toBeNull();
  });
});
