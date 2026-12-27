'use client';

import { unstable_rethrow } from 'next/navigation';
import { useRef, useState } from 'react';

import { SwitchField } from './switch';
import { toast } from './toast';

import { type ActionResult, errorResult } from '@/lib/action-result';

/** A setting that saves as soon as it is flipped, with no Save button. */
export function AutoSaveSwitch({
  label,
  help,
  defaultChecked,
  save,
  disabled,
}: {
  label: string;
  help?: string | undefined;
  defaultChecked: boolean;
  save: (checked: boolean) => Promise<ActionResult>;
  disabled?: boolean | undefined;
}) {
  const [saved, setSaved] = useState(defaultChecked);
  const [server, setServer] = useState(defaultChecked);
  const [pending, setPending] = useState<boolean | null>(null);
  // Not `disabled`: that would drop keyboard focus in the middle of a save.
  const saving = useRef(false);

  if (server !== defaultChecked) {
    setServer(defaultChecked);
    setSaved(defaultChecked);
  }

  async function change(next: boolean): Promise<void> {
    if (saving.current) return;
    saving.current = true;
    setPending(next);
    try {
      const result = await save(next).catch((error: unknown) => {
        unstable_rethrow(error);
        return errorResult(error);
      });
      if (result.status !== 'error') setSaved(next);
      if (result.status !== 'idle') toast[result.status](result.message);
    } finally {
      saving.current = false;
      setPending(null);
    }
  }

  return (
    <SwitchField
      label={label}
      help={help}
      disabled={disabled}
      checked={pending ?? saved}
      onCheckedChange={(next: boolean) => {
        void change(next);
      }}
    />
  );
}
