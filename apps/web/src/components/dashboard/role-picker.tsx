'use client';

/** DJ role choice. Roles are fetched in the browser so the page never waits for Discord. */
import { useEffect, useRef, useState } from 'react';

import type { ApiResponse } from '@discord-music/shared';

import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { Select } from '@/components/ui/select';
import type { listServerRoles } from '@/lib/services/guilds';

type Role = Awaited<ReturnType<typeof listServerRoles>>[number];

export async function fetchData<T>(url: string, signal: AbortSignal): Promise<T> {
  let body: ApiResponse<T>;
  try {
    const response = await fetch(url, { cache: 'no-store', signal });
    body = (await response.json()) as ApiResponse<T>;
  } catch {
    throw new Error('Could not reach the server.');
  }
  if (!body.success) throw new Error(body.error.message);
  return body.data;
}

type Roles =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; roles: readonly Role[] };

export function RolePicker({
  guildId,
  value,
  savedId,
  onChange,
}: {
  guildId: string;
  /** Null means everyone may control the music. */
  value: string | null;
  savedId: string | null;
  onChange: (roleId: string | null) => void;
}) {
  const [roles, setRoles] = useState<Roles>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const [retrying, setRetrying] = useState(false);
  const retryButton = useRef<HTMLButtonElement>(null);
  /** Set when the roles arrive while focus is on "Try again", which then goes. */
  const focusSelect = useRef(false);

  useEffect(() => {
    const controller = new AbortController();
    setRoles({ status: 'loading' });
    fetchData<readonly Role[]>(`/api/server/${guildId}/roles`, controller.signal).then(
      (list) => {
        if (controller.signal.aborted) return;
        focusSelect.current =
          retryButton.current !== null && document.activeElement === retryButton.current;
        setRetrying(false);
        setRoles({ status: 'ready', roles: list });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        setRetrying(false);
        setRoles({ status: 'error', message: (error as Error).message });
      },
    );
    return () => {
      controller.abort();
    };
  }, [guildId, attempt]);

  useEffect(() => {
    if (roles.status !== 'ready' || !focusSelect.current) return;
    focusSelect.current = false;
    document.getElementById('djRoleId')?.focus();
  }, [roles]);

  const known = roles.status === 'ready' ? roles.roles : [];
  const options = [
    { value: '', label: 'Everyone' },
    ...known.map((role) => ({ value: role.id, label: role.name })),
  ];
  // The saved and the chosen role stay listed even when Discord no longer has them.
  for (const id of new Set([savedId, value])) {
    if (id === null || known.some((role) => role.id === id)) continue;
    const label = roles.status === 'ready' ? 'Unavailable role' : 'Saved role';
    options.push({ value: id, label: `${label} (${id})` });
  }

  return (
    <div className="flex min-w-0 flex-col items-start gap-2">
      <Field
        id="djRoleId"
        label="DJ role"
        help={
          roles.status === 'loading' ? 'Loading roles…' : 'Everyone lets anybody control music.'
        }
        error={roles.status === 'error' ? roles.message : undefined}
        className="w-full"
      >
        {(control) => (
          <Select
            {...control}
            options={options}
            value={value ?? ''}
            disabled={roles.status === 'loading'}
            onValueChange={(next) => {
              onChange(next === '' ? null : next);
            }}
          />
        )}
      </Field>
      {(roles.status === 'error' || retrying) && (
        <Button
          ref={retryButton}
          aria-disabled={retrying}
          className="aria-disabled:opacity-50"
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            if (retrying) return;
            setRetrying(true);
            setAttempt((count) => count + 1);
          }}
        >
          Try again
        </Button>
      )}
    </div>
  );
}
