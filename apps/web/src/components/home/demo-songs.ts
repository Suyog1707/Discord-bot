/**
 * Songs for the try-it player on the home page.
 *
 * Invented titles and artists with our own covers, so the page neither borrows
 * real artwork nor suggests an artist endorses the bot.
 */
import type { StaticImageData } from 'next/image';

import blinds from '@/assets/covers/1.jpg';
import cover0 from '@/assets/covers/0.jpg';
import cover11 from '@/assets/covers/11.jpg';
import cover2 from '@/assets/covers/2.jpg';
import cover3 from '@/assets/covers/3.jpg';
import cover4 from '@/assets/covers/4.jpg';
import cover5 from '@/assets/covers/5.jpg';
import cover6 from '@/assets/covers/6.jpg';
import cover7 from '@/assets/covers/7.jpg';
import cover8 from '@/assets/covers/8.jpg';
import cover9 from '@/assets/covers/9.jpg';

export interface DemoSong {
  readonly title: string;
  readonly artist: string;
  readonly seconds: number;
  readonly cover: StaticImageData;
}

const song = (
  title: string,
  artist: string,
  seconds: number,
  cover: StaticImageData,
): DemoSong => ({ title, artist, seconds, cover });

export const LOW_TIDE = song('Low tide', 'Kestrel Row', 242, cover2);
export const PAPER_LANTERNS = song('Paper lanterns', 'Ana Reyes', 187, blinds);
const NIGHT_BUS = song('Night bus home', 'Marlow Finch', 214, cover3);
const SECOND_MONSOON = song('Second monsoon', 'Tara Nair', 201, cover5);
const GLASS_ELEVATOR = song('Glass elevator', 'Odd Hours', 176, cover9);
const KITES = song('Kites over Pune', 'Rohan Dey', 229, cover11);
export const STATIC_BLOOM = song('Static bloom', 'Vela', 195, cover7);
const LAST_TRAIN = song('Last train, first light', 'June Okafor', 258, cover0);
const UMBRELLA = song('Borrowed umbrella', 'The Marrows', 163, cover4);
const SALT_AND_NEON = song('Salt and neon', 'Ilse Brandt', 221, cover8);
const ROOFTOP = song('Rooftop static', 'Kestrel Row', 234, cover6);

export const DEMO_ROOMS = [
  { name: 'Lounge', songs: [LOW_TIDE, PAPER_LANTERNS, NIGHT_BUS, SECOND_MONSOON, GLASS_ELEVATOR] },
  { name: 'Gaming', songs: [SALT_AND_NEON, STATIC_BLOOM, KITES, ROOFTOP] },
  { name: 'Study hall', songs: [LAST_TRAIN, UMBRELLA, NIGHT_BUS] },
] as const;

export const SHOWCASE: readonly DemoSong[] = [
  LAST_TRAIN,
  KITES,
  NIGHT_BUS,
  UMBRELLA,
  SALT_AND_NEON,
  ROOFTOP,
];
