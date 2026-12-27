'use client';

/** The parts of Account settings that need the browser: asking first, and revoking sessions. */
import { unstable_rethrow } from 'next/navigation';
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useTransition,
  type ReactNode,
} from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { ConfirmDialog } from '@/components/ui/confirm-dialog';
import { LocalDate } from '@/components/ui/local-date';
import { toast } from '@/components/ui/toast';
import { type ActionResult, errorResult } from '@/lib/action-result';

function announce(result: ActionResult): void {
  if (result.status !== 'idle') toast[result.status](result.message);
}

/**
 * The linked or the unlinked half of the Spotify card. One component for both,
 * so it can tell its own disconnect from a page that simply loads unlinked.
 */
export function SpotifyConnection({
  linked,
  name,
  account,
  disconnect,
  children,
}: {
  linked: boolean;
  name: string | null;
  account: string;
  disconnect: () => Promise<ActionResult>;
  /** Settings that only exist while linked. */
  children: ReactNode;
}) {
  const disconnecting = useRef(false);
  const connect = useRef<HTMLAnchorElement>(null);

  // The Disconnect button is gone with the link: move on to what replaced it.
  // Not a layout effect, so the closing dialog has let go of focus first.
  useEffect(() => {
    if (linked || !disconnecting.current) return;
    disconnecting.current = false;
    connect.current?.focus();
  }, [linked]);

  if (!linked) {
    return (
      <Button asChild>
        <a ref={connect} href="/api/spotify/authorize">
          Connect Spotify
        </a>
      </Button>
    );
  }

  return (
    <>
      <div className="flex w-full flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="wrap-anywhere font-medium">{name}</p>
          {account !== '' && <p className="text-muted-foreground text-sm">{account}</p>}
        </div>
        <ConfirmDialog
          title="Disconnect Spotify?"
          description="Playlists you already imported stay in your library."
          confirmLabel="Disconnect"
          trigger={
            <Button type="button" variant="destructive" size="sm">
              Disconnect
            </Button>
          }
          onConfirm={async () => {
            // Set first: the unlinked page can arrive before the action returns.
            disconnecting.current = true;
            const result = await disconnect();
            // The dialog shows an error itself.
            if (result.status === 'success') announce(result);
            else disconnecting.current = false;
            return result;
          }}
        />
      </div>
      {children}
    </>
  );
}

/** What the browser needs to know about a session. No IP address, no user agent. */
export interface SessionRow {
  readonly id: string;
  readonly current: boolean;
  readonly browser: string | null;
  readonly system: string | null;
  readonly location: string | null;
  readonly signedInAt: Date;
}

function deviceName({ browser, system }: SessionRow): string {
  if (browser !== null && system !== null) return `${browser} on ${system}`;
  return browser ?? system ?? 'Unknown device';
}

export function SessionList({
  sessions,
  revoke,
  revokeOthers,
}: {
  sessions: readonly SessionRow[];
  revoke: (sessionId: string) => Promise<ActionResult>;
  revokeOthers: () => Promise<ActionResult>;
}) {
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [asking, setAsking] = useState(false);
  const [, startTransition] = useTransition();
  const running = useRef(false);
  const removing = useRef<{ id: string; index: number } | null>(null);
  const list = useRef<HTMLUListElement>(null);
  const others = sessions.some((session) => !session.current);
  // The button stays once shown, so the closing dialog has somewhere to put focus.
  const [hadOthers, setHadOthers] = useState(others);
  if (others && !hadOthers) setHadOthers(true);
  // Two devices can share a name, so each button is also described by its row.
  const detailId = useId();

  // A revoked row takes the focused button with it: move to its neighbour.
  useLayoutEffect(() => {
    const removed = removing.current;
    if (removed === null || sessions.some((session) => session.id === removed.id)) return;
    removing.current = null;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const buttons = [...(list.current?.querySelectorAll('button') ?? [])];
    const next =
      buttons.find((button) => Number(button.getAttribute('data-index')) >= removed.index) ??
      buttons.at(-1);
    (next ?? list.current)?.focus();
  }, [sessions]);

  function revokeOne(id: string, index: number): void {
    if (running.current) return;
    running.current = true;
    removing.current = { id, index };
    setPendingId(id);
    startTransition(async () => {
      try {
        announce(await revoke(id));
      } catch (error) {
        unstable_rethrow(error);
        announce(errorResult(error));
      } finally {
        running.current = false;
        setPendingId(null);
      }
    });
  }

  return (
    <>
      <ul
        ref={list}
        tabIndex={-1}
        aria-label="Signed-in devices"
        className="flex w-full flex-col gap-4"
      >
        {sessions.map((session, index) => (
          <li key={session.id} className="flex items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="wrap-anywhere font-medium">{deviceName(session)}</p>
              <p
                id={`${detailId}-${session.id}`}
                className="text-muted-foreground wrap-anywhere text-sm"
              >
                {session.location ?? 'Unknown location'}, signed in{' '}
                <LocalDate date={session.signedInAt} />
              </p>
            </div>
            {session.current ? (
              <Badge variant="success">This device</Badge>
            ) : (
              // Not `disabled` while running: that would drop keyboard focus.
              <Button
                type="button"
                size="sm"
                variant="outline"
                data-index={index}
                className="aria-disabled:opacity-50"
                aria-label={`Revoke ${deviceName(session)}`}
                aria-describedby={`${detailId}-${session.id}`}
                aria-disabled={pendingId !== null || undefined}
                aria-busy={pendingId === session.id || undefined}
                onClick={() => {
                  revokeOne(session.id, index);
                }}
              >
                {pendingId === session.id ? 'Revoking…' : 'Revoke'}
              </Button>
            )}
          </li>
        ))}
      </ul>

      {hadOthers && (
        <Button
          type="button"
          variant="destructive"
          size="sm"
          className="aria-disabled:opacity-50"
          aria-disabled={!others || undefined}
          onClick={() => {
            if (others) setAsking(true);
          }}
        >
          Sign out all other devices
        </Button>
      )}
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title="Sign out all other devices?"
        description="Every device except this one will have to sign in again."
        confirmLabel="Sign out others"
        onConfirm={async () => {
          const result = await revokeOthers();
          if (result.status === 'success') announce(result);
          return result;
        }}
      />
    </>
  );
}
