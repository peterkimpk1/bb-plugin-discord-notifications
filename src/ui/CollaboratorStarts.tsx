import { useState } from 'react';
import type { Overview } from '../rpc.ts';
import { useApi } from './api.ts';
import { Badge, Button, useToast } from './kit.tsx';

/**
 * The switch for collaborator starts (`discordCollaboratorStarts`, NM-3455): what is on now, and one
 * button that changes it. Turning it on asks first, in place; turning it off does not. It writes the
 * plugin setting, so the settings page and status show the same value. A message sent before the
 * change starts nothing.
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
      toast(r.on ? 'Collaborators can start runs from Discord' : 'Collaborators get a dry run again');
      onChange();
    } finally { setBusy(false); }
  };
  if (asking) {
    return (
      <span role="group" aria-label="Let collaborators start runs?" className="flex flex-wrap items-center gap-2 rounded-md border border-border px-2 py-1">
        <span className="max-w-xl">
          People with a record start runs from their own messages without asking you: on their machine, in their projects,
          within their ceiling, with no cap. They steer and stop only their own runs.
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
          : bot.startsOn ? 'People with a record start runs on their own machine.'
            : 'Nothing starts until "Start runs from Discord" is on too.'}
      </span>
      {on
        ? <Button size="sm" disabled={busy} onClick={() => void set(false)}>Turn off</Button>
        : <Button size="sm" disabled={busy} onClick={() => setAsking(true)}>Let collaborators start runs</Button>}
    </>
  );
}
