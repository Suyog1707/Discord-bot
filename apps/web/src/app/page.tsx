import Image from 'next/image';
import Link from 'next/link';

import { DiscordSignInButton } from '@/components/discord-sign-in-button';
import { CommandDemo } from '@/components/home/command-demo';
import { SHOWCASE } from '@/components/home/demo-songs';
import { PlayerDemo } from '@/components/home/player-demo';
import { Logo } from '@/components/logo';
import { ThemeToggle } from '@/components/theme/theme-toggle';
import { Button } from '@/components/ui/button';
import { getCurrentUser } from '@/lib/auth/session';

/** Everywhere the bot can take a link or a search from. */
const SOURCES = ['Spotify', 'YouTube', 'SoundCloud', 'Deezer'] as const;

function AddToDiscord() {
  return (
    <Button size="lg" asChild>
      <a href="/invite">Add to Discord</a>
    </Button>
  );
}

/**
 * Home page.
 *
 * The header reflects the server-verified session, not merely cookie presence.
 * Signed-out visitors can start Discord OAuth without an intermediate page.
 */
export default async function HomePage() {
  const user = await getCurrentUser();
  return (
    <div className="mx-auto w-full max-w-7xl px-4 sm:px-8">
      <header className="flex h-20 items-center justify-between gap-3">
        {/* The narrowest phones keep the mark and drop the name: the button needs the room. */}
        <Link href="/" className="max-[24rem]:[&_span_span]:sr-only flex h-11 items-center">
          <Logo />
        </Link>
        <div className="flex items-center gap-1.5">
          <ThemeToggle />
          {user !== null ? (
            <Button variant="secondary" asChild>
              <Link href="/dashboard">Open dashboard</Link>
            </Button>
          ) : (
            <DiscordSignInButton redirectTo="/dashboard" size="default" variant="secondary">
              Continue with Discord
            </DiscordSignInButton>
          )}
        </div>
      </header>

      <main className="flex flex-col gap-24 pb-24 pt-8 md:gap-32 md:pt-14">
        <div className="flex flex-col gap-10 md:gap-12">
          <section className="flex flex-col items-start gap-5">
            <h1 className="max-w-[15ch] text-4xl font-semibold leading-[1.06] tracking-tight sm:text-5xl lg:text-6xl">
              Music for every voice channel
            </h1>
            <p className="text-muted-foreground max-w-[48ch] text-lg">
              A Discord music bot that plays a separate queue in each channel. Control it from chat
              or from the web.
            </p>
            <AddToDiscord />
          </section>
          <PlayerDemo />
        </div>

        <CommandDemo />

        <section className="flex flex-col gap-3">
          <h2 className="text-3xl font-semibold tracking-tight">Your playlists come with you</h2>
          <p className="text-muted-foreground max-w-[56ch] text-lg">
            Import from Spotify and re-sync any time. Favorites and listening history are saved for
            you.
          </p>
          <div className="mt-5 grid grid-cols-3 gap-3 md:grid-cols-6">
            {SHOWCASE.map((song) => (
              <Image
                key={song.title}
                src={song.cover}
                alt=""
                sizes="(min-width: 768px) 190px, 33vw"
                className="aspect-square w-full rounded-xl"
              />
            ))}
          </div>
        </section>

        <section className="flex flex-wrap items-baseline gap-x-12 gap-y-4">
          <h2 className="text-xl font-semibold tracking-tight">Plays from</h2>
          <ul className="text-muted-foreground flex flex-wrap gap-x-9 gap-y-2 text-xl">
            {SOURCES.map((source) => (
              <li key={source}>{source}</li>
            ))}
          </ul>
        </section>
      </main>

      <footer className="border-border flex flex-wrap items-center justify-between gap-4 border-t py-8">
        <Logo />
        <AddToDiscord />
      </footer>
    </div>
  );
}
