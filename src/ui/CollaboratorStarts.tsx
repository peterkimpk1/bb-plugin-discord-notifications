import { useState } from 'react';
import type { Overview } from '../rpc.ts';
import { useApi } from './api.ts';
import { Badge, Button, useToast } from './kit.tsx';

/**
 * The switch for collaborator starts (`discordCollaboratorStarts`, NM-3455): what is on now, and one
 * button that changes it. Turning it on asks first, in place; turning it off does not. It writes the
 * plugin setting, so the settings page and status show the same value, and the change restarts the
 * one-minute wait before any run can start from Discord.
 */
export function CollaboratorStarts({ bot, onChange }: { bot: Overview['bot']; onChange: () => void }) {
  const api = useApi();
  const toast = useToast();
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const { on } = bot.collaboratorStarts;
  const set = async (next: boolean) => {
    setAsking(false);
    setBusy(true);
    try {
      const r = await api.call('starts.collaborators', { on: next });
      toast(r.on ? 'Collaborators can start runs from Discord after a one-minute wait' : 'Collaborators get a dry run again');
      onChange();
    } finally { setBusy(false); }
  };
  if (asking) {
    return (
      <span role="group" aria-label="Let collaborators start runs?" className="flex flex-wrap items-center gap-2 rounded-md border border-border px-2 py-1">
        <span className="max-w-xl">
          A collaborator on a channel's list starts a BB thread from their own message without asking you, on the machine you assigned them in People,
          only in projects their record allows, within the channel's and their own ceiling and the same caps as yours. They can steer, answer, stop
          and spawn from their own run's thread only. Messages they sent before this, or in the minute after, start nothing.
        </span>
        <Button size="sm" variant="primary" disabled={busy} onClick={() => void set(true)}>Turn on</Button>
        <Button size="sm" disabled={busy} onClick={() => setAsking(false)}>Cancel</Button>
      </span>
    );
  }
  return (
    <>
      {on ? <Badge tone="warn">Collaborators start runs</Badge> : <Badge>Collaborators: dry run only</Badge>}
      <span>
        {!on ? 'Only the owner\'s messages start runs.'
          : bot.startsOn ? 'A collaborator with a People record starts runs on the machine you assigned them, within both ceilings and the caps.'
            : 'Nothing starts until "Start runs from Discord" is on too.'}
      </span>
      {on
        ? <Button size="sm" disabled={busy} onClick={() => void set(false)}>Turn off</Button>
        : <Button size="sm" disabled={busy} onClick={() => setAsking(true)}>Let collaborators start runs</Button>}
    </>
  );
}
