'use client';

/** Named DJs: chips for the chosen people and a search box to add more. */
import { Plus, UserRound, X } from 'lucide-react';
import Image from 'next/image';
import { useEffect, useId, useRef, useState } from 'react';

import { fetchData } from '@/components/dashboard/role-picker';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import type { searchServerMembers } from '@/lib/services/guilds';
import { cn } from '@/lib/utils';

export type Member = Awaited<ReturnType<typeof searchServerMembers>>[number];

/** A saved DJ. Name and avatar are null when we cannot tell who the id is. */
export interface DjMember {
  readonly id: string;
  readonly name: string | null;
  readonly avatar: string | null;
  /** Discord says this person is not in the server. */
  readonly left?: boolean;
}

const MAX_MEMBERS = 50;
const MAX_QUERY = 32;
const SEARCH_DELAY_MS = 250;

/** The saved picture dates from the person's last sign-in, so it may be gone by now. */
function Avatar({ url }: { url: string | null }) {
  const [failed, setFailed] = useState<string | null>(null);
  return url !== null && url !== failed ? (
    <Image
      src={url}
      alt=""
      width={24}
      height={24}
      className="size-6 shrink-0 rounded-full"
      onError={() => {
        setFailed(url);
      }}
    />
  ) : (
    <span className="bg-secondary flex size-6 shrink-0 items-center justify-center rounded-full">
      <UserRound aria-hidden className="text-muted-foreground size-3.5" />
    </span>
  );
}

export function MemberPicker({
  guildId,
  members,
  onAdd,
  onRemove,
}: {
  guildId: string;
  members: readonly DjMember[];
  onAdd: (member: Member) => void;
  onRemove: (id: string) => void;
}) {
  const full = members.length >= MAX_MEMBERS;
  const addButton = useRef<HTMLButtonElement>(null);

  // Moves focus on before the chip that holds it goes away.
  const focusBeside = (button: HTMLElement) => {
    const chip = button.closest('li');
    const beside = chip?.nextElementSibling ?? chip?.previousElementSibling;
    (beside?.querySelector('button') ?? addButton.current)?.focus();
  };

  return (
    <div role="group" aria-label="DJ members" className="flex min-w-0 flex-col items-start gap-2">
      <p className="text-sm font-medium">DJ members</p>
      {members.length > 0 && (
        <ul className="flex w-full min-w-0 flex-wrap gap-2">
          {members.map((member) => {
            const name = member.name ?? (member.left ? 'Not in this server' : 'Unknown member');
            return (
              <li
                key={member.id}
                className="bg-secondary flex min-w-0 max-w-full items-center gap-2 rounded-lg pl-2.5"
              >
                <Avatar url={member.avatar} />
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium">{name}</span>
                  {member.name === null && (
                    <span className="text-muted-foreground block truncate text-xs">
                      {member.id}
                    </span>
                  )}
                </span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  className="md:pointer-fine:size-11"
                  aria-label={`Remove ${member.name ?? `${name} ${member.id}`}`}
                  onClick={(event) => {
                    focusBeside(event.currentTarget);
                    onRemove(member.id);
                  }}
                >
                  <X aria-hidden />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <Popover>
        <PopoverTrigger asChild>
          <Button
            ref={addButton}
            type="button"
            variant="outline"
            size="sm"
            // Not `disabled`: focus returns here when the last place has just been taken.
            aria-disabled={full}
            className="aria-disabled:opacity-50"
            onClick={(event) => {
              // Stops the trigger from opening the popover.
              if (full) event.preventDefault();
            }}
          >
            <Plus aria-hidden /> Add member
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" aria-label="Add a DJ member">
          <MemberSearch guildId={guildId} members={members} onAdd={onAdd} />
        </PopoverContent>
      </Popover>
      <p className="text-muted-foreground max-w-[62ch] text-sm">
        {full && `You can name at most ${String(MAX_MEMBERS)} DJs. `}
        Like the DJ role, this only applies while they are in the voice channel the bot is playing
        in.
      </p>
    </div>
  );
}

type Result =
  | { query: string; status: 'ready'; members: readonly Member[] }
  | { query: string; status: 'error'; message: string };

/** Mounted only while the popover is open, so each opening starts empty. */
function MemberSearch({
  guildId,
  members,
  onAdd,
}: {
  guildId: string;
  members: readonly DjMember[];
  onAdd: (member: Member) => void;
}) {
  const listId = useId();
  const [text, setText] = useState('');
  const [result, setResult] = useState<Result | null>(null);
  const [active, setActive] = useState(0);
  const [attempt, setAttempt] = useState(0);
  const query = text.trim();

  useEffect(() => {
    if (query === '') return;
    const controller = new AbortController();
    const { signal } = controller;
    const timer = setTimeout(() => {
      const url = `/api/server/${guildId}/members?q=${encodeURIComponent(query)}`;
      fetchData<readonly Member[]>(url, signal).then(
        (found) => {
          if (signal.aborted) return;
          setResult({ query, status: 'ready', members: found });
          setActive(0);
        },
        (error: unknown) => {
          if (signal.aborted) return;
          setResult({ query, status: 'error', message: (error as Error).message });
        },
      );
    }, SEARCH_DELAY_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [guildId, query, attempt]);

  // An answer for other text than what is typed now is not shown.
  const current = result?.query === query ? result : null;
  const found = current?.status === 'ready' ? current.members : [];
  const added = new Set(members.map((member) => member.id));
  const full = members.length >= MAX_MEMBERS;
  const optionId = (index: number) => `${listId}-${String(index)}`;

  const add = (member: Member | undefined) => {
    if (member === undefined || added.has(member.id) || full) return;
    onAdd(member);
  };

  let status: string | null = null;
  if (query === '') status = 'Type a name to search.';
  else if (current === null) status = 'Searching…';
  else if (current.status === 'ready' && found.length === 0) status = 'No member matches.';

  return (
    <div className="flex flex-col gap-2">
      <Input
        role="combobox"
        aria-label="Search members"
        aria-expanded={found.length > 0}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={found.length > 0 ? optionId(active) : undefined}
        autoComplete="off"
        placeholder="Search by name"
        maxLength={MAX_QUERY}
        value={text}
        onChange={(event) => {
          setText(event.target.value);
        }}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            // The portal still bubbles to the settings form; Enter must not save it.
            event.preventDefault();
            add(found[active]);
          } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            if (found.length === 0) return;
            const step = event.key === 'ArrowDown' ? 1 : -1;
            const next = (active + step + found.length) % found.length;
            setActive(next);
            const option = document.getElementById(optionId(next));
            // jsdom has no scrollIntoView.
            if (typeof option?.scrollIntoView === 'function') {
              option.scrollIntoView({ block: 'nearest' });
            }
          }
        }}
      />
      {status !== null && (
        <p role="status" className="text-muted-foreground px-1 text-sm">
          {status}
        </p>
      )}
      {current?.status === 'error' && (
        <div className="flex flex-col items-start gap-2 px-1">
          <p role="alert" className="text-destructive text-sm">
            {current.message}
          </p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              setResult(null);
              setAttempt((count) => count + 1);
            }}
          >
            Try again
          </Button>
        </div>
      )}
      <ul id={listId} role="listbox" aria-label="Members">
        {found.map((member, index) => (
          <li
            key={member.id}
            id={optionId(index)}
            role="option"
            aria-selected={index === active}
            aria-disabled={added.has(member.id) || full}
            // Keeps focus, and the arrow keys, in the search box.
            onMouseDown={(event) => {
              event.preventDefault();
            }}
            onClick={() => {
              add(member);
            }}
            className={cn(
              'flex min-h-11 min-w-0 cursor-pointer items-center gap-2.5 rounded-lg px-2 text-sm font-medium aria-disabled:cursor-default',
              index === active && 'bg-accent',
            )}
          >
            <Avatar url={member.avatar} />
            <span className="min-w-0 flex-1 truncate">{member.name}</span>
            {added.has(member.id) && <span className="text-muted-foreground text-xs">Added</span>}
          </li>
        ))}
      </ul>
    </div>
  );
}
