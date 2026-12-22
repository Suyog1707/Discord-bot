/**
 * Tints the page with the colour of the song's cover.
 *
 * The cover is read through Next's image optimiser because that makes it
 * same-origin: a canvas refuses to hand back pixels from another site. The
 * result is one muted colour in `--song`; globals.css derives the light and
 * dark versions from it, so this file knows nothing about themes.
 */

/** What is asking for a tint. The room being viewed outranks the mini player. */
type ToneSource = 'page' | 'player';

const covers = new Map<ToneSource, string | null>();
const sampled = new Map<string, string | null>();
const SAMPLE_SIZE = 16;

/** Average colour as a muted `hsl()`, or null for a cover with no real hue. */
export function mutedColor(pixels: Uint8ClampedArray): string | null {
  let red = 0;
  let green = 0;
  let blue = 0;
  let total = 0;
  for (let index = 0; index + 3 < pixels.length; index += 4) {
    const r = pixels[index] ?? 0;
    const g = pixels[index + 1] ?? 0;
    const b = pixels[index + 2] ?? 0;
    // Colourful pixels count for more, so a black border cannot wash it out.
    const weight = 1 + (Math.max(r, g, b) - Math.min(r, g, b));
    red += r * weight;
    green += g * weight;
    blue += b * weight;
    total += weight;
  }
  if (total === 0) return null;
  red /= total * 255;
  green /= total * 255;
  blue /= total * 255;

  const max = Math.max(red, green, blue);
  const spread = max - Math.min(red, green, blue);
  if (spread < 0.03) return null;
  const sector =
    max === red
      ? (green - blue) / spread
      : max === green
        ? 2 + (blue - red) / spread
        : 4 + (red - green) / spread;
  const hue = Math.round((sector * 60 + 360) % 360);
  const saturation = Math.round(Math.min(spread / max, 0.36) * 100);
  return `hsl(${String(hue)} ${String(saturation)}% 38%)`;
}

async function sample(url: string): Promise<string | null> {
  const known = sampled.get(url);
  if (known !== undefined) return known;
  let color: string | null = null;
  try {
    const image = new Image();
    image.src = url.startsWith('/') ? url : `/_next/image?url=${encodeURIComponent(url)}&w=64&q=75`;
    await image.decode();
    const canvas = document.createElement('canvas');
    canvas.width = SAMPLE_SIZE;
    canvas.height = SAMPLE_SIZE;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    if (context !== null) {
      context.drawImage(image, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
      color = mutedColor(context.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE).data);
    }
  } catch {
    // An unreadable cover just means the neutral background.
  }
  sampled.set(url, color);
  return color;
}

async function apply(): Promise<void> {
  const url = covers.get('page') ?? covers.get('player') ?? null;
  const color = url === null ? null : await sample(url);
  // A newer song may have arrived while this cover was loading.
  if (url !== (covers.get('page') ?? covers.get('player') ?? null)) return;
  const root = document.documentElement.style;
  if (color === null) root.removeProperty('--song');
  else root.setProperty('--song', color);
}

export function setTone(source: ToneSource, coverUrl: string | null): void {
  if ((covers.get(source) ?? null) === coverUrl) return;
  covers.set(source, coverUrl);
  void apply();
}
