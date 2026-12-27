import { ErrorCode, isAppError } from '@discord-music/shared';
import type { Metadata } from 'next';
import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';

import { SignOutButton } from '@/components/auth/sign-out-button';
import { SessionList, SpotifyConnection } from '@/components/dashboard/account-settings';
import { PageHeader } from '@/components/dashboard/page-header';
import { ThemePicker } from '@/components/theme/theme-toggle';
import { AutoSaveSwitch } from '@/components/ui/auto-save-switch';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { LocalDate } from '@/components/ui/local-date';
import { type ActionResult, errorResult } from '@/lib/action-result';
import { requireUserOrRedirect } from '@/lib/auth/session';
import { data } from '@/lib/data';
import { loadPage } from '@/lib/load-page';

export const metadata: Metadata = { title: 'Settings' };
export const dynamic = 'force-dynamic';

const PATH = '/dashboard/settings';

/** What the linked account lets us read, in words. `null` when neither. */
function readAccess(scopes: readonly string[]): string | null {
  const playlists = scopes.includes('playlist-read-private');
  const liked = scopes.includes('user-library-read');
  if (playlists && liked) return 'Can read your playlists and liked songs';
  if (playlists) return 'Can read your playlists';
  return liked ? 'Can read your liked songs' : null;
}

/** Runs one change for a server action and reports how it went. */
async function change(run: () => Promise<unknown>, message: string): Promise<ActionResult> {
  try {
    await requireUserOrRedirect(PATH);
    await run();
    revalidatePath(PATH);
    return { status: 'success', message };
  } catch (error) {
    unstable_rethrow(error);
    return errorResult(error);
  }
}

export default async function AccountSettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ spotify?: string }>;
}) {
  const [{ profile, sessions, spotify, spotifyConfigured }, { spotify: outcome }] =
    await Promise.all([loadPage(PATH, () => data('getSettingsPage')), searchParams]);
  const account = [spotify.country, readAccess(spotify.scopes)]
    .filter((part) => part !== null)
    .join(' · ');

  async function disconnect() {
    'use server';
    return change(() => data('disconnectSpotify'), 'Spotify disconnected');
  }

  async function saveAutoplay(optIn: boolean) {
    'use server';
    return change(
      () => data('setSpotifyAutoplayOptIn', optIn),
      optIn ? 'Autoplay now uses your Spotify' : 'Autoplay no longer uses your Spotify',
    );
  }

  async function revoke(sessionId: string) {
    'use server';
    return change(
      () =>
        data('revokeSession', sessionId).catch((error: unknown) => {
          // Already revoked elsewhere: reload so the stale row goes.
          if (isAppError(error) && error.code === ErrorCode.NOT_FOUND) revalidatePath(PATH);
          throw error;
        }),
      'Device signed out',
    );
  }

  async function revokeOthers() {
    'use server';
    return change(() => data('revokeOtherSessions'), 'Other devices signed out');
  }

  return (
    <div className="flex flex-col gap-7">
      <PageHeader
        title="Account settings"
        description="Your profile, theme, Spotify link and active sessions."
      >
        {/* From 640px the sidebar has it. */}
        <div className="sm:hidden">
          <SignOutButton />
        </div>
      </PageHeader>

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-6">
          <Card>
            <CardHeader>
              <CardTitle role="heading" aria-level={2}>
                Profile
              </CardTitle>
              <CardDescription>Synced from Discord at each sign-in.</CardDescription>
            </CardHeader>
            <CardContent>
              {/* Columns wide enough that a Discord ID stays in one piece. */}
              <dl className="grid grid-cols-[repeat(auto-fit,minmax(min(13rem,100%),1fr))] gap-4">
                {profile.globalName !== null && (
                  <div className="min-w-0">
                    <dt className="text-muted-foreground text-sm">Display name</dt>
                    <dd className="wrap-anywhere font-medium">{profile.globalName}</dd>
                  </div>
                )}
                <div className="min-w-0">
                  <dt className="text-muted-foreground text-sm">Username</dt>
                  <dd className="wrap-anywhere font-medium">{profile.username}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-muted-foreground text-sm">Discord ID</dt>
                  <dd className="wrap-anywhere font-medium">{profile.discordId}</dd>
                </div>
                <div className="col-span-full min-w-0">
                  <dt className="text-muted-foreground text-sm">Email</dt>
                  <dd className="wrap-anywhere font-medium">{profile.email ?? 'Not shared'}</dd>
                </div>
                <div className="min-w-0">
                  <dt className="text-muted-foreground text-sm">Member since</dt>
                  <dd className="font-medium">
                    <LocalDate date={profile.createdAt} />
                  </dd>
                </div>
              </dl>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle role="heading" aria-level={2}>
                Spotify
              </CardTitle>
              <CardDescription>
                {spotify.linked
                  ? 'Your account is linked, so you can import your playlists and Liked Songs.'
                  : 'Link your Spotify account to import playlists and Liked Songs.'}
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col items-start gap-5">
              {outcome === 'linked' && spotify.linked && (
                <p role="status">Spotify account linked.</p>
              )}
              {(outcome === 'denied' || outcome === 'invalid' || outcome === 'failed') && (
                <p role="alert" className="text-destructive">
                  Spotify linking did not complete. Please try again.
                </p>
              )}
              {!spotifyConfigured ? (
                <p className="text-muted-foreground">
                  Spotify linking is not available on this site yet.
                </p>
              ) : (
                <SpotifyConnection
                  linked={spotify.linked}
                  name={spotify.displayName ?? spotify.spotifyId}
                  account={account}
                  disconnect={disconnect}
                >
                  <AutoSaveSwitch
                    label="Use my Spotify for autoplay"
                    help="Lets the bot treat your playlists and Liked Songs as music you already like, and pick new songs in the same taste, but only in voice channels you are actually sitting in. Turn this off to keep Spotify linked for playback alone."
                    defaultChecked={spotify.autoplayOptIn}
                    save={saveAutoplay}
                  />
                </SpotifyConnection>
              )}
            </CardContent>
          </Card>
        </div>

        <div className="flex min-w-0 flex-col gap-6">
          <Card>
            <CardHeader>
              <CardTitle role="heading" aria-level={2}>
                Theme
              </CardTitle>
              <CardDescription>Remembered on this device.</CardDescription>
            </CardHeader>
            <CardContent>
              <ThemePicker />
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle role="heading" aria-level={2}>
                Active sessions
              </CardTitle>
              <CardDescription>
                Signed-in devices. Revoke anything you do not recognise.
              </CardDescription>
            </CardHeader>
            <CardContent className="flex flex-col items-start gap-5">
              <SessionList
                sessions={sessions.map(
                  ({ id, current, browser, system, location, signedInAt }) => ({
                    id,
                    current,
                    browser,
                    system,
                    location,
                    signedInAt,
                  }),
                )}
                revoke={revoke}
                revokeOthers={revokeOthers}
              />
            </CardContent>
          </Card>
        </div>
      </div>
    </div>
  );
}
