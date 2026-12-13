import { useEffect, useState } from 'react';
import { blankPerson, GITHUB_LOGIN, GITHUB_LOGIN_RULE, type PersonInput } from '../intake/people.ts';
import type { Overview, PersonView } from '../rpc.ts';
import { useApi } from './api.ts';
import { PERMISSION, PR_LIMIT, SeatPicker } from './ChannelsPage.tsx';
import { Badge, Button, Card, ConfirmDialog, Field, Icon, Listbox, Problems, TextInput, cx, useToast } from './kit.tsx';

const toInput = (p: PersonView): PersonInput => ({
  discordUserId: p.discordUserId, name: p.name, hostId: p.hostId, projectIds: p.projectIds, ceiling: p.ceiling, githubLogin: p.githubLogin,
});
/** The login as it is saved: trimmed and lowercase, and an empty box is no login. */
const loginOf = (typed: string | null | undefined) => typed?.trim().toLowerCase() || null;
const hostName = (o: Overview, id: string | null) => (id ? o.hosts.find(h => h.id === id)?.name ?? id : null);
/** Whether this person's own messages can start runs: the owner's when starting is on, a collaborator's when collaborator starts are on too. */
const starts = (o: Overview, p: PersonView) => o.bot.startsOn && (p.isOwner || o.bot.collaboratorStarts.on);

/**
 * One record per Discord sender: their own BB machine, the projects they may use and their ceiling.
 * A dry run names that machine and never anyone else's. With starting runs on, the owner's own run goes to
 * the owner's machine and nowhere else. A collaborator's message starts one only with collaborator starts
 * on too, and only on that collaborator's own machine.
 */
export function PeoplePage({ overview, people, selected, creating, onSelect, onSaved, onRemoved, onCreated, onCancelCreate }: {
  overview: Overview; people: PersonView[]; selected: string | null; creating: boolean;
  onSelect: (id: string) => void; onSaved: (p: PersonView) => void; onRemoved: (id: string) => void;
  onCreated: (p: PersonView) => void; onCancelCreate: () => void;
}) {
  const person = people.find(p => p.discordUserId === selected) ?? people[0] ?? null;
  return (
    <div className="flex flex-col gap-4 md:flex-row md:items-start">
      <nav aria-label="People" className="md:sticky md:top-0 md:w-64 md:shrink-0">
        <ul className="flex gap-2 overflow-x-auto pb-1 md:flex-col md:gap-1 md:overflow-visible md:pb-0">
          {people.map(p => (
            <li key={p.discordUserId} className="shrink-0 md:shrink">
              <button type="button" aria-current={!creating && p.discordUserId === person?.discordUserId ? 'page' : undefined} onClick={() => onSelect(p.discordUserId)}
                className={cx('grid w-full grid-cols-[16px_1fr] items-start gap-x-2.5 rounded-md border px-3 py-2 text-left',
                  !creating && p.discordUserId === person?.discordUserId ? 'border-border bg-accent' : 'border-transparent hover:bg-accent/60')}>
                <Icon name="user" className="mt-0.5 text-muted-foreground" />
                <span className="min-w-0">
                  <span className="flex items-center gap-2 text-sm font-medium">
                    <span className="truncate">{p.name}</span>
                    {p.isOwner ? <Badge tone="good">Owner</Badge> : <Badge>{starts(overview, p) ? 'Collaborator' : 'Dry run'}</Badge>}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">{hostName(overview, p.hostId) ?? 'No machine'}</span>
                </span>
              </button>
            </li>
          ))}
          {people.length === 0 && !creating && <li className="px-3 py-2 text-xs text-muted-foreground">Nobody yet. Add yourself first.</li>}
        </ul>
      </nav>
      <div className="min-w-0 flex-1">
        {creating ? <NewPerson people={people} onCreated={onCreated} onCancel={onCancelCreate} />
          : person ? <PersonDetail key={person.discordUserId} overview={overview} person={person} onSaved={onSaved} onRemoved={onRemoved} />
            : (
              <Card title="People" description="Each person who sends requests from Discord gets one record: their own machine, the projects they may use and a ceiling.">
                <p className="text-sm text-muted-foreground">Without a record, a sender's dry run says they have no machine.</p>
              </Card>
            )}
      </div>
    </div>
  );
}

function NewPerson({ people, onCreated, onCancel }: { people: PersonView[]; onCreated: (p: PersonView) => void; onCancel: () => void }) {
  const api = useApi();
  const [id, setId] = useState('');
  const [name, setName] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const validId = /^\d{17,20}$/.test(id);
  const taken = people.some(p => p.discordUserId === id);
  const create = async () => {
    setSaving(true);
    const r = await api.call('people.save', { person: blankPerson(id, name.trim()), expectedUpdatedAt: null });
    setSaving(false);
    if (r.ok) onCreated(r.person); else setProblems(r.problems);
  };
  return (
    <Card title="New person" description="Starts with no machine, no projects and no seats. Their dry runs say so until you fill them in.">
      <Problems problems={[...problems, ...(taken ? ['This Discord user already has a record'] : [])]} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Discord user ID" hint="17 to 20 digits. In Discord: Developer Mode, then Copy User ID.">
          <TextInput className="font-mono" inputMode="numeric" value={id} invalid={id.length > 0 && !validId} onChange={e => setId(e.target.value.trim())} />
        </Field>
        <Field label="Name"><TextInput value={name} maxLength={60} onChange={e => setName(e.target.value)} /></Field>
      </div>
      <div className="mt-3 flex justify-end gap-2">
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="primary" disabled={!validId || taken || !name.trim() || saving} onClick={() => void create()}>Add person</Button>
      </div>
    </Card>
  );
}

function PersonDetail({ overview, person, onSaved, onRemoved }: { overview: Overview; person: PersonView; onSaved: (p: PersonView) => void; onRemoved: (id: string) => void }) {
  const api = useApi();
  const toast = useToast();
  const saved = toInput(person);
  const savedKey = JSON.stringify(saved);
  const [draft, setDraft] = useState(saved);
  const [problems, setProblems] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [confirm, setConfirm] = useState(false);
  // Reset only when the stored record changes, never on an unrelated re-render.
  useEffect(() => { setDraft(JSON.parse(savedKey) as PersonInput); setProblems([]); }, [savedKey]);
  const dirty = (['name', 'hostId', 'projectIds', 'ceiling'] as const).filter(k => JSON.stringify(draft[k]) !== JSON.stringify(saved[k])).length
    + (loginOf(draft.githubLogin) !== loginOf(saved.githubLogin) ? 1 : 0);
  const login = loginOf(draft.githubLogin);
  const loginInvalid = login !== null && !GITHUB_LOGIN.test(login);
  const set = <K extends keyof PersonInput>(k: K, v: PersonInput[K]) => setDraft(d => ({ ...d, [k]: v }));
  const c = draft.ceiling;
  const host = overview.hosts.find(h => h.id === draft.hostId);

  const save = async () => {
    if (loginInvalid) return;
    setSaving(true);
    const r = await api.call('people.save', { person: { ...draft, githubLogin: login }, expectedUpdatedAt: person.updatedAt });
    setSaving(false);
    if (!r.ok) { setProblems(r.problems); return; }
    onSaved(r.person);
    toast('Saved');
  };

  return (
    <div className="space-y-4">
      <div className="min-w-0">
        <h2 className="flex flex-wrap items-center gap-2 text-xl font-semibold">
          {person.name}
          {person.isOwner && <Badge tone="good">Owner</Badge>}
        </h2>
        <p className="mt-0.5 font-mono text-xs text-muted-foreground">{person.discordUserId}</p>
      </div>
      <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
        {!starts(overview, person) ? `${person.name}'s messages get a dry run that names this machine. They start nothing.`
          : person.isOwner ? `${person.name}'s own messages can start a run on this machine, in any work type, within each channel's ceiling and caps.`
            : `${person.name}'s own messages can start a run on this machine, in the projects below, within both this ceiling and each channel's, and the caps.`}
      </p>
      <Card title="Their machine" description={starts(overview, person) ? 'A run this person starts from Discord goes to this machine and no other.' : 'A dry run names this machine. Nothing starts on it from Discord.'}
        dirty={dirty} saving={saving} onSave={() => void save()} onDiscard={() => { setDraft(saved); setProblems([]); }}>
        <Problems problems={problems} />
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Name"><TextInput value={draft.name} maxLength={60} onChange={e => set('name', e.target.value)} /></Field>
          <Field label="Machine" hint={host ? (host.status === 'connected' ? 'Online now' : 'Offline now') : 'The BB machine this person works on'}>
            <Listbox
              label="Machine"
              value={draft.hostId ?? 'none'}
              options={[{ value: 'none', label: 'None: nothing of theirs runs' }, ...overview.hosts.map(h => ({ value: h.id, label: h.name, detail: h.status === 'connected' ? 'Online' : 'Offline' }))]}
              onChange={v => set('hostId', v === 'none' ? null : v)}
            />
          </Field>
          <Field label="GitHub login" hint="Only you enter it. Factory's Contributors view uses it to match their pull requests and issues." error={loginInvalid ? GITHUB_LOGIN_RULE : undefined}>
            <TextInput aria-label="GitHub login" className="font-mono" autoComplete="off" spellCheck={false} maxLength={60} placeholder="octocat"
              value={draft.githubLogin ?? ''} invalid={loginInvalid} onChange={e => set('githubLogin', e.target.value)} />
          </Field>
          <Field label="Projects they may use" wide hint="A channel's project must also be one of these">
            <div role="group" aria-label="Projects" className="flex flex-wrap gap-1.5">
              {overview.projects.map(p => {
                const on = draft.projectIds.includes(p.id);
                return (
                  <button key={p.id} type="button" aria-pressed={on}
                    onClick={() => set('projectIds', on ? draft.projectIds.filter(x => x !== p.id) : [...draft.projectIds, p.id])}
                    className={cx('inline-flex h-8 items-center gap-1.5 rounded-md border px-2.5 text-sm', on ? 'border-primary/60 bg-primary/5 font-medium' : 'border-border text-muted-foreground hover:bg-accent/60')}>
                    {on && <Icon name="check" className="size-3" />}{p.name}
                  </button>
                );
              })}
            </div>
          </Field>
          <Field label="Seats they can be routed to" wide hint="Their ceiling narrows each channel's: both must allow a seat">
            <SeatPicker seats={overview.registry.seats} selected={c.seats}
              onToggle={seat => set('ceiling', { ...c, seats: c.seats.includes(seat) ? c.seats.filter(s => s !== seat) : [...c.seats, seat] })} />
          </Field>
          <Field label="Permission mode">
            <Listbox label="Permission mode" value={c.permissionMode} options={overview.options.permissionModes.map(m => PERMISSION[m]!)} onChange={v => set('ceiling', { ...c, permissionMode: v })} />
          </Field>
          <Field label="Pull request limit">
            <Listbox label="Pull request limit" value={c.pullRequest} options={PR_LIMIT} onChange={v => set('ceiling', { ...c, pullRequest: v })} />
          </Field>
        </div>
      </Card>
      <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border px-4 py-3">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold">Remove {person.name}</h3>
          <p className="text-xs text-muted-foreground">Their dry runs will say they have no machine. Recorded messages stay in the ledger.</p>
        </div>
        <Button variant="danger" size="sm" onClick={() => setConfirm(true)}>Remove</Button>
      </section>
      <ConfirmDialog open={confirm} title={`Remove ${person.name}?`} body={<>Nothing of theirs can run until you add them again.</>} confirm="Remove person"
        onCancel={() => setConfirm(false)}
        onConfirm={async () => {
          setConfirm(false);
          const r = await api.call('people.remove', { id: person.discordUserId });
          if (r.ok) { onRemoved(person.discordUserId); toast(`Removed ${person.name}`); } else toast(r.problems.join('; '));
        }} />
    </div>
  );
}
