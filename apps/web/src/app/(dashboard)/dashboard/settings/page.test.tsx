import { NotFoundError } from '@discord-music/shared';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { revalidatePath } from 'next/cache';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import AccountSettingsPage from './page';

import { Toaster, toast } from '@/components/ui/toast';

const data = vi.hoisted(() => vi.fn());

vi.mock('@/lib/data', () => ({ data }));
vi.mock('@/lib/load-page', () => ({
  loadPage: (_path: string, load: () => Promise<unknown>) => load(),
}));
vi.mock('@/lib/auth/session', () => ({ requireUserOrRedirect: vi.fn() }));
vi.mock('next/cache', () => ({ revalidatePath: vi.fn() }));
vi.mock('@/components/auth/sign-out-button', () => ({
  SignOutButton: () => <button type="button">Sign out</button>,
}));

const profile = {
  discordId: '123456789012345678',
  username: 'sam',
  globalName: 'Sam',
  email: 'a.rather.long.address@example-domain.test',
  createdAt: new Date('2026-12-23T12:00:00Z'),
};

const spotify = {
  linked: true,
  displayName: 'Sam on Spotify',
  spotifyId: 'sam',
  country: null,
  scopes: ['playlist-read-private', 'user-library-read'],
  autoplayOptIn: false,
};

const session = {
  current: false,
  browser: 'Chrome',
  system: 'Windows',
  location: 'Pune, IN',
  signedInAt: new Date('2026-12-23T12:00:00Z'),
  ipAddress: '203.0.113.7',
  userAgent: 'raw user agent',
};

const sessions = [
  { ...session, id: 'here', current: true },
  { ...session, id: 'b', browser: 'Firefox', system: null, location: null },
  { ...session, id: 'c', browser: null, system: 'Android' },
  { ...session, id: 'd', browser: null, system: null },
];

let settings: Record<string, unknown>;

beforeEach(() => {
  vi.clearAllMocks();
  toast.dismiss();
  settings = { profile, sessions, spotify, spotifyConfigured: true };
  data.mockImplementation((name: string) =>
    Promise.resolve(name === 'getSettingsPage' ? settings : undefined),
  );
});

async function view(outcome?: string) {
  const page = async () => (
    <>
      {await AccountSettingsPage({
        searchParams: Promise.resolve(outcome === undefined ? {} : { spotify: outcome }),
      })}
      <Toaster />
    </>
  );
  const { rerender, container } = render(await page());
  return {
    container,
    /** What revalidation does: the same page again with fresh data. */
    refresh: async () => {
      rerender(await page());
    },
  };
}

const click = async (element: HTMLElement) => {
  await act(async () => {
    fireEvent.click(element);
    await Promise.resolve();
  });
};

const button = (name: string) => screen.getByRole('button', { name });
const autoplay = () => screen.getByRole('switch', { name: 'Use my Spotify for autoplay' });
const mutations = () => data.mock.calls.filter(([name]) => name !== 'getSettingsPage');
/** The toaster's own live regions, apart from any message on the page. */
const said = (role: 'status' | 'alert') =>
  screen
    .getAllByRole(role)
    .map((region) => region.textContent)
    .join('');

describe('profile', () => {
  it('gives the email a full row that only wraps when it has to', async () => {
    await view();
    const email = screen.getByText(profile.email);
    expect(email).toHaveClass('wrap-anywhere');
    expect(email).not.toHaveClass('break-all');
    expect(email.parentElement).toHaveClass('col-span-full');
    expect(screen.getByText(profile.discordId)).toBeVisible();
    expect(screen.getByText('Sam')).toBeVisible();
    expect(screen.getByText('Member since').nextElementSibling).toHaveTextContent('23 Dec 2026');
  });

  it('keeps sign out for widths without a sidebar', async () => {
    await view();
    expect(button('Sign out').parentElement).toHaveClass('sm:hidden');
  });
});

describe('Spotify', () => {
  it.each([
    [['playlist-read-private', 'user-library-read'], 'Can read your playlists and liked songs'],
    [['playlist-read-private'], 'Can read your playlists'],
    [['user-library-read'], 'Can read your liked songs'],
    [['user-read-email'], null],
  ])('describes the access of %j', async (scopes, text) => {
    settings = { ...settings, spotify: { ...spotify, scopes } };
    const { container } = await view();
    expect(screen.queryByText(/^Can read/u)?.textContent ?? null).toBe(text);
    expect(container).not.toHaveTextContent(scopes[0] ?? '');
  });

  it('saves the switch at once', async () => {
    await view();
    await click(autoplay());
    expect(mutations()).toEqual([['setSpotifyAutoplayOptIn', true]]);
    expect(autoplay()).toBeChecked();
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard/settings');
    expect(said('status')).toContain('Autoplay now uses your Spotify');
    expect(screen.queryByRole('button', { name: 'Save preference' })).not.toBeInTheDocument();
  });

  it('flips the switch back when saving fails', async () => {
    await view();
    data.mockRejectedValueOnce(new Error('database password'));
    await click(autoplay());
    expect(autoplay()).not.toBeChecked();
    expect(said('alert')).not.toBe('');
    expect(said('alert')).not.toContain('database password');
  });

  it('asks before disconnecting', async () => {
    await view();
    await click(button('Disconnect'));
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      'Playlists you already imported stay in your library.',
    );
    await click(button('Cancel'));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    expect(mutations()).toEqual([]);

    await click(button('Disconnect'));
    await click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Disconnect' }),
    );
    expect(mutations()).toEqual([['disconnectSpotify']]);
    expect(await screen.findByText('Spotify disconnected', { selector: 'li p' })).toBeVisible();
  });

  it('moves focus to Connect Spotify after its own disconnect', async () => {
    const { refresh } = await view();
    await click(button('Disconnect'));
    await click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Disconnect' }),
    );
    settings = { ...settings, spotify: { ...spotify, linked: false, scopes: [] } };
    await refresh();
    const connect = screen.getByRole('link', { name: 'Connect Spotify' });
    await vi.waitFor(() => {
      expect(connect).toHaveFocus();
    });
    // Radix returns focus on a timer after the dialog goes; it must not undo this.
    await act(() => new Promise((resolve) => setTimeout(resolve, 20)));
    expect(connect).toHaveFocus();
  });

  it('takes no focus when the page loads unlinked', async () => {
    settings = { ...settings, spotify: { ...spotify, linked: false, scopes: [] } };
    await view();
    expect(screen.getByRole('link', { name: 'Connect Spotify' })).not.toHaveFocus();
    expect(document.body).toHaveFocus();
  });

  it('keeps the configuration message free of variable names', async () => {
    settings = { ...settings, spotifyConfigured: false };
    const { container } = await view();
    expect(screen.getByText('Spotify linking is not available on this site yet.')).toBeVisible();
    expect(container).not.toHaveTextContent('SPOTIFY_');
  });

  it('keeps the linked message', async () => {
    await view('linked');
    expect(screen.getByText('Spotify account linked.')).toBeVisible();
  });

  it.each(['denied', 'invalid', 'failed'])('reports a %s link', async (outcome) => {
    await view(outcome);
    expect(screen.getByText(/did not complete/u)).toBeVisible();
  });
});

describe('sessions', () => {
  it('names each device and never shows an address', async () => {
    const { container } = await view();
    const rows = within(screen.getByRole('list', { name: 'Signed-in devices' })).getAllByRole(
      'listitem',
    );
    expect(rows[0]).toHaveTextContent('Chrome on Windows');
    expect(rows[0]).toHaveTextContent('Pune, IN, signed in 23 Dec 2026');
    expect(rows[0]).toHaveTextContent('This device');
    expect(rows[0]?.querySelector('button')).toBeNull();
    expect(rows[1]).toHaveTextContent('FirefoxUnknown location, signed in');
    expect(rows[2]).toHaveTextContent('Android');
    expect(rows[3]).toHaveTextContent('Unknown device');
    expect(container).not.toHaveTextContent('203.0.113.7');
    expect(container).not.toHaveTextContent('raw user agent');
  });

  it('revokes one and moves focus to the next row', async () => {
    const { refresh } = await view();
    const revoke = button('Revoke Firefox');
    revoke.focus();
    await click(revoke);
    expect(mutations()).toEqual([['revokeSession', 'b']]);
    expect(said('status')).toContain('Device signed out');

    settings = { ...settings, sessions: sessions.filter(({ id }) => id !== 'b') };
    await refresh();
    expect(button('Revoke Android')).toHaveFocus();
  });

  it('keeps the row and says so when revoking fails', async () => {
    await view();
    data.mockRejectedValueOnce(new Error('boom'));
    await click(button('Revoke Firefox'));
    expect(said('alert')).not.toBe('');
    expect(button('Revoke Firefox')).not.toHaveAttribute('aria-disabled');
  });

  it('drops a row that was already revoked elsewhere', async () => {
    const { refresh } = await view();
    data.mockRejectedValueOnce(new NotFoundError('Session not found.'));
    const revoke = button('Revoke Firefox');
    revoke.focus();
    await click(revoke);
    expect(revalidatePath).toHaveBeenCalledWith('/dashboard/settings');
    expect(said('alert')).toContain('Session not found.');

    settings = { ...settings, sessions: sessions.filter(({ id }) => id !== 'b') };
    await refresh();
    expect(screen.queryByRole('button', { name: 'Revoke Firefox' })).not.toBeInTheDocument();
    expect(button('Revoke Android')).toHaveFocus();
  });

  it('does not reload after any other failure', async () => {
    await view();
    data.mockRejectedValueOnce(new Error('boom'));
    await click(button('Revoke Firefox'));
    expect(revalidatePath).not.toHaveBeenCalled();
  });

  it('tells identical devices apart', async () => {
    settings = {
      ...settings,
      sessions: [
        sessions[0],
        { ...session, id: 'x' },
        { ...session, id: 'y', location: 'Delhi, IN' },
      ],
    };
    await view();
    const [first, second] = screen.getAllByRole('button', { name: 'Revoke Chrome on Windows' });
    expect(first).toHaveAccessibleDescription('Pune, IN, signed in 23 Dec 2026');
    expect(second).toHaveAccessibleDescription('Delhi, IN, signed in 23 Dec 2026');
  });

  it('offers sign out of others when a session arrives later, and keeps it', async () => {
    settings = { ...settings, sessions: sessions.slice(0, 1) };
    const { refresh } = await view();
    settings = { ...settings, sessions: sessions.slice(0, 2) };
    await refresh();
    const all = button('Sign out all other devices');
    all.focus();
    await click(all);
    await click(button('Sign out others'));

    settings = { ...settings, sessions: sessions.slice(0, 1) };
    await refresh();
    await vi.waitFor(() => {
      expect(all).toHaveFocus();
    });
    expect(all).toHaveAttribute('aria-disabled', 'true');
  });

  it('asks before signing out the others and keeps focus', async () => {
    const { refresh } = await view();
    const all = button('Sign out all other devices');
    all.focus();
    await click(all);
    await click(button('Cancel'));
    expect(mutations()).toEqual([]);

    all.focus();
    await click(all);
    await click(button('Sign out others'));
    expect(mutations()).toEqual([['revokeOtherSessions']]);

    settings = { ...settings, sessions: sessions.slice(0, 1) };
    await refresh();
    await vi.waitFor(() => {
      expect(all).toHaveFocus();
    });
    expect(all).toHaveAttribute('aria-disabled', 'true');
  });

  it('offers no sign out of others when this is the only device', async () => {
    settings = { ...settings, sessions: sessions.slice(0, 1) };
    await view();
    expect(
      screen.queryByRole('button', { name: 'Sign out all other devices' }),
    ).not.toBeInTheDocument();
  });
});
