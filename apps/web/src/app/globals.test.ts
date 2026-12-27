import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

/** WCAG contrast of the text tokens over every surface, in both themes. */

type Rgb = [number, number, number];
interface Colour {
  rgb: Rgb;
  alpha: number;
}

const css = readFileSync(resolve(import.meta.dirname, 'globals.css'), 'utf8').replace(
  /\/\*[\s\S]*?\*\//g,
  '',
);
const supports = css.slice(css.indexOf('@supports (color: oklch('));

function block(source: string, selector: ':root' | '.dark'): Map<string, string> {
  const body = new RegExp(`${selector.replace('.', '\\.')} \\{([^}]*)\\}`).exec(source)?.[1];
  if (body === undefined) throw new Error(`No ${selector} block`);
  return new Map(
    [...body.matchAll(/(--[\w-]+):\s*([^;]+);/g)].map((match) => [match[1]!, match[2]!.trim()]),
  );
}

const linear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const gamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
const clamp = (c: number) => Math.min(1, Math.max(0, c));

function toOklab(colour: Rgb): Rgb {
  const [r, g, b] = colour.map(linear) as Rgb;
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  return [
    0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  ];
}

function fromOklab([L, a, b]: Rgb): Rgb {
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
  ].map((c) => clamp(gamma(c))) as Rgb;
}

/** Reads the forms the tokens use: #rrggbb, rgb(r g b / a%) and oklch(). */
function parse(value: string): Colour {
  const hex = /^#([0-9a-f]{6})$/i.exec(value)?.[1];
  if (hex !== undefined) {
    return {
      rgb: [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255) as Rgb,
      alpha: 1,
    };
  }
  const rgb = /^rgb\((\d+) (\d+) (\d+)(?: \/ ([\d.]+)%)?\)$/.exec(value);
  if (rgb) {
    return {
      rgb: [1, 2, 3].map((i) => Number(rgb[i]) / 255) as Rgb,
      alpha: rgb[4] === undefined ? 1 : Number(rgb[4]) / 100,
    };
  }
  const oklch = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(value);
  if (oklch) {
    const [L, C, H] = [1, 2, 3].map((i) => Number(oklch[i])) as Rgb;
    const hue = (H * Math.PI) / 180;
    return { rgb: fromOklab([L, C * Math.cos(hue), C * Math.sin(hue)]), alpha: 1 };
  }
  throw new Error(`Unreadable colour: ${value}`);
}

const over = (top: Colour, bottom: Rgb): Rgb =>
  top.rgb.map((c, i) => c * top.alpha + bottom[i]! * (1 - top.alpha)) as Rgb;

function luminance(colour: Rgb): number {
  const [r, g, b] = colour.map(linear) as Rgb;
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: Rgb, b: Rgb): number {
  const [high, low] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

function hsl(h: number, s: number, l: number): Rgb {
  const channel = (n: number) => {
    const k = (n + h / 30) % 12;
    return l - s * Math.min(l, 1 - l) * Math.max(-1, Math.min(k - 3, 9 - k, 1));
  };
  return [channel(0), channel(8), channel(4)];
}

const songs: Rgb[] = [parse('#4a4c55').rgb];
for (let hue = 0; hue < 360; hue += 5) {
  for (const saturation of [0, 0.09, 0.18, 0.27, 0.36]) songs.push(hsl(hue, saturation, 0.38));
}

const themes = [
  { name: 'light', selector: ':root' as const },
  { name: 'dark', selector: '.dark' as const },
];

describe.each(themes)('$name theme contrast', ({ selector }) => {
  const root = block(css, ':root');
  const tokens = selector === ':root' ? root : new Map([...root, ...block(css, '.dark')]);
  const token = (name: string): Colour => {
    const value = tokens.get(`--${name}`);
    if (value === undefined) throw new Error(`No --${name}`);
    return parse(value);
  };

  const oklchTint = /oklch\(from var\(--song\) ([\d.]+) calc\(c \* ([\d.]+)\) h\)/.exec(
    block(supports, selector).get('--ambient') ?? '',
  );
  const mixTint = /color-mix\(in oklab, var\(--song\) (\d+)%, var\(--background\)\)/.exec(
    tokens.get('--ambient') ?? '',
  );

  const tints: [string, (song: Rgb) => Rgb][] = [
    [
      'relative colour',
      (song) => {
        const [, a, b] = toOklab(song);
        const chroma = Number(oklchTint![2]);
        return fromOklab([Number(oklchTint![1]), a * chroma, b * chroma]);
      },
    ],
    [
      'color-mix fallback',
      (song) => {
        const share = Number(mixTint![1]) / 100;
        const base = toOklab(token('background').rgb);
        return fromOklab(toOklab(song).map((v, i) => v * share + base[i]! * (1 - share)) as Rgb);
      },
    ],
  ];

  it.each(tints)('keeps text at 4.5:1 with the %s tint', (_, tint) => {
    expect(oklchTint).not.toBeNull();
    expect(mixTint).not.toBeNull();

    // The wash fades into the plain background, so both ends count.
    const page = [token('background').rgb, ...songs.map(tint)];
    const card = page.map((base) => over(token('card'), base));
    const popover = [token('popover').rgb];
    const on = (name: string, bases: Rgb[]) => bases.map((base) => over(token(name), base));
    const surfaces = {
      page,
      card,
      'card + accent': on('accent', card),
      'card + secondary': on('secondary', card),
      'card + brand-soft': on('brand-soft', card),
      'page + accent': on('accent', page),
      'page + secondary': on('secondary', page),
      'page + brand-soft': on('brand-soft', page),
      sidebar: on('sidebar', page),
      'sidebar + accent': on('accent', on('sidebar', page)),
      popover,
      'popover + accent': on('accent', popover),
      'popover + brand-soft': on('brand-soft', popover),
    };

    const failures: string[] = [];
    for (const text of [
      'foreground',
      'muted-foreground',
      'destructive',
      'success',
      'warning',
      'brand',
    ]) {
      for (const [surface, bases] of Object.entries(surfaces)) {
        const worst = Math.min(...bases.map((base) => contrast(token(text).rgb, base)));
        if (worst < 4.5) failures.push(`${text} on ${surface}: ${worst.toFixed(2)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it.each(tints)('keeps the switch and brand marks at 3:1 with the %s tint', (_, tint) => {
    const page = [token('background').rgb, ...songs.map(tint)];
    const surfaces = {
      page,
      card: page.map((base) => over(token('card'), base)),
      popover: [token('popover').rgb],
    };

    const failures: string[] = [];
    for (const mark of ['input', 'brand']) {
      for (const [surface, bases] of Object.entries(surfaces)) {
        const worst = Math.min(...bases.map((base) => contrast(over(token(mark), base), base)));
        if (worst < 3) failures.push(`${mark} on ${surface}: ${worst.toFixed(2)}`);
      }
    }
    expect(failures).toEqual([]);
  });

  it.each(['brand', 'primary', 'destructive'])('keeps text on solid %s at 4.5:1', (name) => {
    expect(contrast(token(`${name}-foreground`).rgb, token(name).rgb)).toBeGreaterThanOrEqual(4.5);
  });
});
