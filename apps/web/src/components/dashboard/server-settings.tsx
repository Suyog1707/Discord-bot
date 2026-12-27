'use client';

/**
 * Server settings. Only fields the user touched are sent, so saving never
 * overwrites what was changed from Discord in the meantime.
 */
import { Loader2 } from 'lucide-react';
import { unstable_rethrow } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

import { MemberPicker, type DjMember, type Member } from '@/components/dashboard/member-picker';
import { fetchData, RolePicker } from '@/components/dashboard/role-picker';
import { AutoSaveSwitch } from '@/components/ui/auto-save-switch';
import { Button } from '@/components/ui/button';
import { Field } from '@/components/ui/field';
import { NumberField } from '@/components/ui/number-field';
import { Slider } from '@/components/ui/slider';
import { toast } from '@/components/ui/toast';
import { type ActionResult, errorResult } from '@/lib/action-result';
import type { nameSavedDjs, ServerDetail, UpdateGuildSettingsInput } from '@/lib/services/guilds';

type Settings = ServerDetail['settings'];
type Lookup = Awaited<ReturnType<typeof nameSavedDjs>>[number];

/** The dashboard's ceiling. Discord's /volume allows more. */
const SLIDER_MAX = 100;

/** The fields behind the Save button, as far as the user has touched them. */
interface Draft {
  defaultVolume?: number;
  /** The auto-leave field's text, which may be blank or out of range. */
  leave?: string;
  djRoleId?: string | null;
  djUserIds?: readonly string[];
}

/** At most two decimals, so a saved 90 seconds reads as 1.5 and not as 2. */
const toMinutes = (seconds: number) => Math.round((seconds / 60) * 100) / 100;

const MIN_MINUTES = 1;
const MAX_MINUTES = 60;

/** Null for blank or anything that is not a number. */
const parseMinutes = (text: string) =>
  text.trim() === '' || !Number.isFinite(Number(text)) ? null : Number(text);

const clampMinutes = (minutes: number) => Math.min(MAX_MINUTES, Math.max(MIN_MINUTES, minutes));

/** What saving this draft would send: only fields that differ from the saved ones. */
function changesOf(draft: Draft, saved: Settings): UpdateGuildSettingsInput {
  const changes: UpdateGuildSettingsInput = {};
  const { defaultVolume, leave, djRoleId, djUserIds } = draft;
  const minutes = leave === undefined ? null : parseMinutes(leave);
  if (defaultVolume !== undefined && defaultVolume !== saved.defaultVolume) {
    changes.defaultVolume = defaultVolume;
  }
  if (minutes !== null && minutes !== toMinutes(saved.leaveOnEmptyAfter)) {
    changes.leaveOnEmptyAfter = Math.round(clampMinutes(minutes) * 60);
  }
  if (djRoleId !== undefined && djRoleId !== saved.djRoleId) changes.djRoleId = djRoleId;
  if (
    djUserIds !== undefined &&
    (djUserIds.length !== saved.djUserIds.length ||
      djUserIds.some((id) => !saved.djUserIds.includes(id)))
  ) {
    changes.djUserIds = [...djUserIds];
  }
  return changes;
}

/**
 * Asks Discord, through our server, who the unnamed saved DJs are: after mount
 * and again when that set changes. A failure is silent, the id stays shown.
 */
function useDjLookup(guildId: string, unnamed: string): ReadonlyMap<string, Lookup> {
  const [looked, setLooked] = useState<ReadonlyMap<string, Lookup>>(new Map());

  useEffect(() => {
    if (unnamed === '') return;
    const controller = new AbortController();
    fetchData<readonly Lookup[]>(`/api/server/${guildId}/djs`, controller.signal).then(
      (found) => {
        if (controller.signal.aborted) return;
        // `unknown` never replaces an earlier answer.
        const answered = found.filter((one) => one.status !== 'unknown');
        setLooked(
          (current) => new Map([...current, ...answered.map((one) => [one.id, one] as const)]),
        );
      },
      () => undefined,
    );
    return () => {
      controller.abort();
    };
  }, [guildId, unnamed]);

  return looked;
}

export function ServerSettings({
  guildId,
  settings,
  djUsers,
  save,
}: {
  guildId: string;
  settings: Settings;
  djUsers: readonly DjMember[];
  save: (changes: UpdateGuildSettingsInput) => Promise<ActionResult>;
}) {
  const [server, setServer] = useState(settings);
  const [saved, setSaved] = useState(settings);
  const [draft, setDraft] = useState<Draft>({});
  const [saving, setSaving] = useState(false);
  const [picked, setPicked] = useState<ReadonlyMap<string, Member>>(new Map());
  const [leaveError, setLeaveError] = useState(false);
  const busy = useRef(false);
  const form = useRef<HTMLFormElement>(null);

  if (server !== settings) {
    setServer(settings);
    setSaved(settings);
  }

  // A blank field changes nothing, but Save must still answer for it.
  const dirty =
    Object.keys(changesOf(draft, saved)).length > 0 ||
    (draft.leave !== undefined && parseMinutes(draft.leave) === null);
  // Undefined leaves the field's text alone, so half typed input is not rewritten.
  const typed = draft.leave === undefined ? null : parseMinutes(draft.leave);
  let leaveValue: number | undefined;
  if (draft.leave === undefined) leaveValue = toMinutes(saved.leaveOnEmptyAfter);
  else if (typed !== null && typed === clampMinutes(typed)) leaveValue = typed;
  const volume = draft.defaultVolume ?? Math.min(saved.defaultVolume, SLIDER_MAX);
  const djRoleId = draft.djRoleId === undefined ? saved.djRoleId : draft.djRoleId;
  const djUserIds = draft.djUserIds ?? saved.djUserIds;
  const named = (id: string) =>
    picked.get(id) ?? djUsers.find((user) => user.id === id && user.name !== null);
  const looked = useDjLookup(
    guildId,
    saved.djUserIds
      .filter((id) => !named(id))
      .sort()
      .join(),
  );
  const members = djUserIds.map((id): DjMember => {
    const known = named(id);
    if (known) return known;
    const found = looked.get(id);
    if (found?.status === 'member') return found;
    return { ...unknownMember(id), left: found?.status === 'left' };
  });

  const leaveInput = () => form.current?.elements.namedItem('leaveMinutes') as HTMLInputElement;

  const edit = (patch: Draft) => {
    setLeaveError(false);
    setDraft((current) => ({ ...current, ...patch }));
  };

  async function send(changes: UpdateGuildSettingsInput): Promise<ActionResult> {
    try {
      return await save(changes);
    } catch (error) {
      unstable_rethrow(error);
      return errorResult(error);
    }
  }

  /**
   * The draft with auto-leave taken from what the field shows now, since Enter
   * submits before blur has clamped it. Null when the field holds no number.
   */
  function readDraft(): Draft | null {
    const input = leaveInput();
    const minutes = parseMinutes(input.value);
    const rest = { ...draft };
    delete rest.leave;
    if (minutes === null) return null;
    if (minutes === toMinutes(saved.leaveOnEmptyAfter)) return rest;
    // Shown as it will be stored: within range, to the second.
    const shown = String(toMinutes(Math.round(clampMinutes(minutes) * 60)));
    input.value = shown;
    return { ...rest, leave: shown };
  }

  async function submit(): Promise<void> {
    if (busy.current) return;
    const sent = readDraft();
    if (sent === null) {
      setLeaveError(true);
      return;
    }
    setDraft(sent);
    const changes = changesOf(sent, saved);
    if (Object.keys(changes).length === 0) return;
    busy.current = true;
    setSaving(true);
    try {
      const result = await send(changes);
      if (result.status !== 'idle') toast[result.status](result.message);
      if (result.status === 'error') return;
      // Shown as saved at once, so the old value never flashes back.
      setSaved((current) => ({ ...current, ...changes }) as Settings);
      // Anything edited while the save ran stays in the draft.
      setDraft((current) =>
        Object.fromEntries(
          Object.entries(current).filter(([key, value]) => sent[key as keyof Draft] !== value),
        ),
      );
    } finally {
      busy.current = false;
      setSaving(false);
    }
  }

  const toggle = (key: 'announceNowPlaying' | 'stayConnected' | 'autoplayEnabled') => ({
    defaultChecked: saved[key],
    save: (checked: boolean) => send({ [key]: checked }),
  });

  const aboveMax = draft.defaultVolume === undefined && saved.defaultVolume > SLIDER_MAX;

  return (
    <form
      ref={form}
      className="flex min-w-0 flex-col gap-6"
      // A saved 90 seconds shows as 1.5, which the browser would refuse against step 1.
      noValidate
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <Field
        id="defaultVolume"
        label="Default volume"
        help={
          aboveMax
            ? `Saved at ${String(saved.defaultVolume)}% from Discord. It stays until you move this slider.`
            : undefined
        }
      >
        {(control) => (
          <Slider
            id={control.id}
            aria-describedby={control['aria-describedby']}
            suffix="%"
            max={SLIDER_MAX}
            value={volume}
            onValueChange={(next) => {
              edit({ defaultVolume: next });
            }}
          />
        )}
      </Field>

      <Field
        id="leaveOnEmptyAfter"
        label="Auto-leave after"
        help="How long the bot waits alone."
        error={leaveError ? 'Enter 1 to 60 minutes.' : undefined}
      >
        {(control) => (
          // NumberField reports only numbers in range; this hears every keystroke.
          <div
            className="self-start"
            onChange={(event) => {
              edit({ leave: (event.target as HTMLInputElement).value });
            }}
          >
            <NumberField
              {...control}
              name="leaveMinutes"
              min={MIN_MINUTES}
              max={MAX_MINUTES}
              suffix="min"
              value={leaveValue}
              onValueChange={(next) => {
                edit({ leave: String(next) });
              }}
            />
          </div>
        )}
      </Field>

      <RolePicker
        guildId={guildId}
        value={djRoleId}
        savedId={saved.djRoleId}
        onChange={(next) => {
          edit({ djRoleId: next });
        }}
      />

      <MemberPicker
        guildId={guildId}
        members={members}
        onAdd={(member) => {
          setPicked((current) => new Map(current).set(member.id, member));
          edit({ djUserIds: [...djUserIds, member.id] });
        }}
        onRemove={(removed) => {
          edit({ djUserIds: djUserIds.filter((id) => id !== removed) });
        }}
      />

      <div className="flex flex-wrap items-center gap-3">
        {/* aria-disabled, not disabled: a disabled button drops keyboard focus. */}
        <Button
          type="submit"
          aria-disabled={!dirty || saving}
          aria-busy={saving || undefined}
          className="aria-disabled:opacity-50"
        >
          {saving && <Loader2 aria-hidden className="animate-spin" />}
          Save settings
        </Button>
        <Button
          type="button"
          variant="ghost"
          aria-disabled={!dirty || saving}
          className="aria-disabled:opacity-50"
          onClick={() => {
            if (!dirty || saving) return;
            setDraft({});
            setLeaveError(false);
            // The value prop may not change, so the text is put back here.
            leaveInput().value = String(toMinutes(saved.leaveOnEmptyAfter));
          }}
        >
          Discard
        </Button>
      </div>

      <div className="flex flex-col gap-4">
        <p className="text-muted-foreground text-sm">
          These switches save as soon as you flip them.
        </p>
        <AutoSaveSwitch
          label="Announce now playing"
          help="Posts each song in the text channel."
          {...toggle('announceNowPlaying')}
        />
        <AutoSaveSwitch
          label="24/7 mode"
          help="Stay in voice and rejoin after restarts."
          {...toggle('stayConnected')}
        />
        <AutoSaveSwitch
          label="Smart autoplay"
          help="Continue with similar tracks when the queue ends."
          {...toggle('autoplayEnabled')}
        />
      </div>
    </form>
  );
}

const unknownMember = (id: string): DjMember => ({ id, name: null, avatar: null });
