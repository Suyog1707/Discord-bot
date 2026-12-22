import type { Metadata } from 'next';
import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';

import { requireUserOrRedirect } from '@/lib/auth/session';
import {
  disconnectSpotify,
  getSpotifyStatus,
  setSpotifyAutoplayOptIn,
} from '@/lib/services/spotify';
import { isSpotifyConfigured } from '@/lib/spotify/client';
import { formString } from '@/lib/forms';
import {
  getProfile,
  listSessions,
  revokeOtherSessions,
  revokeSession,
} from '@/lib/services/account';
import { SignOutButton } from '@/components/auth/sign-out-button';
import { PageHeader } from '@/components/dashboard/page-header';
import { PendingSubmitButton } from '@/components/dashboard/pending-submit-button';
import { SwitchField } from '@/components/dashboard/switch-field';
import { ThemePicker } from '@/components/theme/theme-toggle';
import { describeDevice } from '@/lib/device';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';

export const metadata: Metadata = { title: 'Settings' };
export const dynamic = 'force-dynamic';

async function sessionTokenFromCookies(): Promise<string | null> {
  const store = await cookies();
  return (
    store.get('__Secure-authjs.session-token')?.value ??
    store.get('authjs.session-token')?.value ??
    null
  );
}

export default async function AccountSettingsPage({
  searchParams,
}: {
  searchParams: Promise<{ spotify?: string }>;
}) {
  const user = await requireUserOrRedirect('/dashboard/settings');
  const [profile, sessions, spotify, params] = await Promise.all([
    getProfile(user.id),
    sessionTokenFromCookies().then((token) => listSessions(user.id, token)),
    getSpotifyStatus(user.id),
    searchParams,
  ]);
  const spotifyConfigured = isSpotifyConfigured();
  const spotifyOutcome = params.spotify;

  async function unlinkSpotify() {
    'use server';
    const actor = await requireUserOrRedirect('/dashboard/settings');
    await disconnectSpotify(actor.id);
    revalidatePath('/dashboard/settings');
  }

  async function toggleAutoplayOptIn(formData: FormData) {
    'use server';
    const actor = await requireUserOrRedirect('/dashboard/settings');
    await setSpotifyAutoplayOptIn(actor.id, formData.get('optIn') === 'on');
    revalidatePath('/dashboard/settings');
  }

  async function revokeOne(formData: FormData) {
    'use server';
    const actor = await requireUserOrRedirect('/dashboard/settings');
    await revokeSession(actor.id, formString(formData, 'sessionId'));
    revalidatePath('/dashboard/settings');
  }

  async function revokeOthers() {
    'use server';
    const actor = await requireUserOrRedirect('/dashboard/settings');
    await revokeOtherSessions(actor.id, await sessionTokenFromCookies());
    revalidatePath('/dashboard/settings');
  }

  return (
    <div className="flex flex-col gap-7">
      <PageHeader
        title="Account settings"
        description="Your profile, theme, Spotify link and active sessions."
      >
        {/* The sidebar has it on wide screens. */}
        <div className="md:hidden">
          <SignOutButton />
        </div>
      </PageHeader>

      <div className="grid grid-cols-1 items-start gap-6 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle>Profile</CardTitle>
            <CardDescription>Synced from Discord at each sign-in.</CardDescription>
          </CardHeader>
          <CardContent>
            <dl className="grid gap-4 sm:grid-cols-2">
              {[
                ['Username', profile.globalName ?? profile.username],
                ['Email', profile.email ?? 'Not shared'],
                ['Discord ID', profile.discordId],
                ['Member since', profile.createdAt.toLocaleDateString()],
              ].map(([label, value]) => (
                <div key={label} className="min-w-0">
                  <dt className="text-muted-foreground text-sm">{label}</dt>
                  <dd className="break-words font-medium">{value}</dd>
                </div>
              ))}
            </dl>
          </CardContent>
        </Card>

        <Card>
          <CardHeader>
            <CardTitle>Theme</CardTitle>
            <CardDescription>Remembered on this device.</CardDescription>
          </CardHeader>
          <CardContent>
            <ThemePicker />
          </CardContent>
        </Card>
      </div>

      <Card>
        <CardHeader>
          <CardTitle>Spotify</CardTitle>
          <CardDescription>
            Link your Spotify account to import playlists, albums and Liked Songs.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col items-start gap-5">
          {spotifyOutcome === 'linked' && <p role="status">Spotify account linked.</p>}
          {(spotifyOutcome === 'denied' ||
            spotifyOutcome === 'invalid' ||
            spotifyOutcome === 'failed') && (
            <p role="alert" className="text-destructive">
              Spotify linking did not complete. Please try again.
            </p>
          )}
          {!spotifyConfigured ? (
            <p className="text-muted-foreground">
              Spotify integration is not configured on this deployment (SPOTIFY_CLIENT_ID /
              SPOTIFY_CLIENT_SECRET).
            </p>
          ) : spotify.linked ? (
            <>
              <div className="flex w-full flex-wrap items-center justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-medium">{spotify.displayName ?? spotify.spotifyId}</p>
                  <p className="text-muted-foreground break-words text-sm">
                    {spotify.country !== null ? `${spotify.country}, ` : ''}
                    scopes: {spotify.scopes.join(', ')}
                  </p>
                </div>
                <form action={unlinkSpotify}>
                  <PendingSubmitButton
                    variant="destructive"
                    size="sm"
                    pendingLabel="Disconnecting…"
                  >
                    Disconnect
                  </PendingSubmitButton>
                </form>
              </div>
              <form action={toggleAutoplayOptIn} className="flex flex-col items-start gap-4">
                <SwitchField
                  name="optIn"
                  label="Use my Spotify for autoplay"
                  help="Lets the bot treat your playlists and Liked Songs as music you already like, and pick new songs in the same taste, but only in voice channels you are actually sitting in. Turn this off to keep Spotify linked for playback alone."
                  defaultChecked={spotify.autoplayOptIn}
                />
                <PendingSubmitButton size="sm" variant="secondary" pendingLabel="Saving…">
                  Save preference
                </PendingSubmitButton>
              </form>
            </>
          ) : (
            <Button asChild>
              <a href="/api/spotify/authorize">Connect Spotify</a>
            </Button>
          )}
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle>Active sessions</CardTitle>
          <CardDescription>
            Signed-in devices. Revoke anything you do not recognise.
          </CardDescription>
        </CardHeader>
        <CardContent className="flex flex-col items-start gap-5">
          <ul className="flex w-full flex-col gap-4">
            {sessions.map((session) => (
              <li key={session.id} className="flex items-center justify-between gap-3">
                <span className="min-w-0">
                  <span
                    className="block truncate font-medium"
                    title={session.userAgent ?? undefined}
                  >
                    {describeDevice(session.userAgent)}
                  </span>
                  <span className="text-muted-foreground block text-sm">
                    {session.ipAddress ?? 'Unknown IP'}, signed in{' '}
                    {session.createdAt.toLocaleString()}
                  </span>
                </span>
                {session.current ? (
                  <Badge variant="success">This device</Badge>
                ) : (
                  <form action={revokeOne}>
                    <input type="hidden" name="sessionId" value={session.id} />
                    <PendingSubmitButton size="sm" variant="outline" pendingLabel="Revoking…">
                      Revoke
                    </PendingSubmitButton>
                  </form>
                )}
              </li>
            ))}
          </ul>

          {sessions.some((session) => !session.current) && (
            <form action={revokeOthers}>
              <PendingSubmitButton variant="destructive" size="sm" pendingLabel="Signing out…">
                Sign out all other devices
              </PendingSubmitButton>
            </form>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
