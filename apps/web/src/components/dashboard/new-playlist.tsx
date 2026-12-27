'use client';

import { FileUp, Plus } from 'lucide-react';
import { useState, useTransition, type SyntheticEvent, type ReactNode } from 'react';

import { toastResult } from './resync-button';
import { attempt } from './use-song-pages';

import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogTrigger } from '@/components/ui/dialog';
import { Field } from '@/components/ui/field';
import { FileUpload } from '@/components/ui/file-upload';
import { Input } from '@/components/ui/input';
import type { ActionResult } from '@/lib/action-result';

type FormAction = (formData: FormData) => Promise<ActionResult>;

/**
 * A button that opens a form. A failure is shown in the dialog and keeps what
 * was typed; success closes it.
 */
function FormDialog({
  trigger,
  title,
  submitLabel,
  action,
  check,
  children,
}: {
  trigger: ReactNode;
  title: string;
  submitLabel: string;
  action: FormAction;
  /** A problem to show without asking the server. */
  check?: (formData: FormData) => string | null;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pending, startTransition] = useTransition();

  const submit = (event: SyntheticEvent<HTMLFormElement>) => {
    // Not a form `action`: React would empty the fields even after a failure.
    event.preventDefault();
    if (pending) return;
    const formData = new FormData(event.currentTarget);
    const problem = check?.(formData) ?? null;
    setError(problem);
    if (problem !== null) return;
    startTransition(async () => {
      const result: ActionResult = await attempt(() => action(formData));
      if (result.status === 'error') {
        setError(result.message);
      } else {
        setOpen(false);
        toastResult(result);
      }
    });
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        setError(null);
        setOpen(next);
      }}
    >
      <DialogTrigger asChild>{trigger}</DialogTrigger>
      <DialogContent title={title}>
        <form onSubmit={submit} className="mt-3 flex flex-col gap-4">
          {children}
          {error !== null && (
            <p role="alert" className="text-destructive text-sm">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="submit" loading={pending}>
              {submitLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

const needFile = (formData: FormData) => {
  const file = formData.get('file');
  return file instanceof File && file.size > 0 ? null : 'Choose a .json file first.';
};

/** The two ways to start a playlist of your own. */
export function NewPlaylist({
  create,
  importFile,
}: {
  create: FormAction;
  importFile: FormAction;
}) {
  return (
    <div className="flex flex-wrap gap-2">
      <FormDialog
        trigger={
          <Button type="button">
            <Plus aria-hidden /> New playlist
          </Button>
        }
        title="New playlist"
        submitLabel="Create"
        action={create}
      >
        <Field id="playlist-name" label="Name">
          {(control) => <Input {...control} name="name" required maxLength={100} />}
        </Field>
        <Field id="playlist-description" label="Description (optional)">
          {(control) => <Input {...control} name="description" maxLength={500} />}
        </Field>
        <Field id="playlist-folder" label="Folder (optional)">
          {(control) => <Input {...control} name="folder" maxLength={100} />}
        </Field>
      </FormDialog>
      <FormDialog
        trigger={
          <Button type="button" variant="secondary">
            <FileUp aria-hidden /> Import a file
          </Button>
        }
        title="Import a file"
        submitLabel="Import"
        action={importFile}
        check={needFile}
      >
        <Field id="playlist-file" label="Playlist export">
          {({ id }) => (
            <FileUpload
              id={id}
              name="file"
              accept=".json,application/json"
              maxBytes={1_024_000}
              hint="A .json file exported from a playlist"
            />
          )}
        </Field>
      </FormDialog>
    </div>
  );
}
