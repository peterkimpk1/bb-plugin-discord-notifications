import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { ChannelInput } from '../intake/channels.ts';
import type { ChannelView, Overview, TryResult } from '../rpc.ts';
import { useApi } from './api.ts';
import { Badge, Button, Card, ConfirmDialog, Field, Icon, Listbox, Problems, TextInput, cx, useToast, type Option } from './kit.tsx';

export const PERMISSION: Record<string, Option<'accept-edits' | 'auto' | 'full'>> = {
  'accept-edits': { value: 'accept-edits', label: 'Accept edits', detail: 'Edits files; asks before other commands' },
  auto: { value: 'auto', label: 'Auto', detail: 'Runs what the provider judges safe' },
  full: { value: 'full', label: 'Full', detail: 'Runs any command without asking' },
};
export const PR_LIMIT: Option<'none' | 'draft' | 'ready'>[] = [
  { value: 'none', label: 'No pull request', detail: 'The brief asks for commits on the branch only' },
  { value: 'draft', label: 'Draft pull request', detail: 'The brief asks for a draft at most' },
  { value: 'ready', label: 'Ready pull request', detail: 'The brief asks for a ready pull request at most' },
];

const toInput = (c: ChannelView): ChannelInput => ({
  id: c.id, name: c.name, area: c.area, projectId: c.projectId, otherProjectIds: c.otherProjectIds, discordChannelId: c.discordChannelId,
  keywords: c.keywords, allowedUserIds: c.allowedUserIds, ceiling: c.ceiling,
  perUserDailyCap: c.perUserDailyCap, channelDailyCap: c.channelDailyCap, unknownSenders: c.unknownSenders,
  startWork: c.startWork, runsAtOnce: c.runsAtOnce, maxRunMinutes: c.maxRunMinutes,
});
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const slugify = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);

export function ChannelsPage({ overview, channels, selected, onSelect, onSaved, onRemoved, creating, onCreated, onCancelCreate }: {
  overview: Overview; channels: ChannelView[]; selected: string | null; onSelect: (id: string) => void;
  onSaved: (c: ChannelView) => void; onRemoved: (id: string) => void;
  creating: boolean; onCreated: (c: ChannelView) => void; onCancelCreate: () => void;
}) {
  const channel = channels.find(c => c.id === selected) ?? channels[0] ?? null;
  return (
    <div className="flex flex-col gap-4 md:flex-row md:items-start">
      <nav aria-label="Channels" className="md:sticky md:top-0 md:w-64 md:shrink-0">
        <ul className="flex gap-2 overflow-x-auto pb-1 md:flex-col md:gap-1 md:overflow-visible md:pb-0">
          {channels.map(c => (
            <li key={c.id} className="shrink-0 md:shrink">
              <button
                type="button"
                aria-current={c.id === channel?.id ? 'page' : undefined}
                onClick={() => onSelect(c.id)}
                className={cx(
                  'grid w-full grid-cols-[16px_1fr] items-start gap-x-2.5 rounded-md border px-3 py-2 text-left',
                  c.id === channel?.id ? 'border-border bg-accent' : 'border-transparent hover:bg-accent/60',
                )}
              >
                <Icon name="hash" className="mt-0.5 text-muted-foreground" />
                <span className="min-w-0">
                  <span className="flex items-center gap-2 text-sm font-medium">
                    <span className="truncate">{c.name}</span>
                    {c.isDefault && <Badge>Default</Badge>}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">{summaryLine(c, overview)}</span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </nav>
      <div className="min-w-0 flex-1">
        {creating ? <NewChannel overview={overview} channels={channels} onCreated={onCreated} onCancel={onCancelCreate} />
          : channel ? <ChannelDetail key={channel.id} overview={overview} channel={channel} onSaved={onSaved} onRemoved={onRemoved} />
            : <p className="text-sm text-muted-foreground">No channels yet.</p>}
      </div>
    </div>
  );
}

function summaryLine(c: ChannelView, overview: Overview) {
  const project = overview.projects.find(p => p.id === c.projectId)?.name;
  const people = c.allowedUserIds.length;
  return [project ?? 'No project', `${people} ${people === 1 ? 'person' : 'people'}`, c.webhookSet ? null : 'no webhook'].filter(Boolean).join(' · ');
}

function NewChannel({ overview, channels, onCreated, onCancel }: { overview: Overview; channels: ChannelView[]; onCreated: (c: ChannelView) => void; onCancel: () => void }) {
  const api = useApi();
  const [name, setName] = useState('');
  const [area, setArea] = useState('');
  const [projectId, setProjectId] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const id = slugify(name);
  const create = async () => {
    setSaving(true);
    const blank: ChannelInput = {
      id, name: name.trim(), area: area.trim(), projectId, otherProjectIds: [], discordChannelId: '', keywords: [], allowedUserIds: [],
      ceiling: { seats: [], permissionMode: 'accept-edits', pullRequest: 'draft' }, perUserDailyCap: 3, channelDailyCap: 10, unknownSenders: 'silent', startWork: [], runsAtOnce: 1, maxRunMinutes: 120,
    };
    const r = await api.call('channels.save', { channel: blank, expectedUpdatedAt: null });
    setSaving(false);
    if (r.ok) onCreated(r.channel); else setProblems(r.problems);
  };
  const taken = channels.some(c => c.id === id);
  return (
    <Card title="New channel" description="It starts closed: the bot answers nobody here until you add people and seats.">
      <Problems problems={problems} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name" hint={id ? `Type --channel ${id} to dry-run it` : 'Lowercase letters, digits and dashes work best'} error={taken ? 'A channel with this name exists' : undefined}>
          <TextInput autoFocus value={name} onChange={e => setName(e.target.value)} placeholder="storefront" invalid={taken} />
        </Field>
        <Field label="Area" hint="One line Jev reads as context">
          <TextInput value={area} onChange={e => setArea(e.target.value)} placeholder="Shopify storefront and checkout" />
        </Field>
        <Field label="BB project">
          <Listbox label="BB project" value={projectId} onChange={setProjectId} options={overview.projects.map(p => ({ value: p.id, label: p.name }))} />
        </Field>
      </div>
      <div className="mt-4 flex justify-end gap-2">
        <Button variant="ghost" onClick={onCancel}>Cancel</Button>
        <Button variant="primary" disabled={!id || taken || saving} onClick={create}>{saving ? 'Adding…' : 'Add channel'}</Button>
      </div>
    </Card>
  );
}

/** One card's draft over the saved channel. Each card saves only its own fields. */
function useDraft<K extends keyof ChannelInput>(channel: ChannelView, keys: readonly K[], onSaved: (c: ChannelView) => void) {
  const api = useApi();
  const toast = useToast();
  const saved = useMemo(() => {
    const picked = {} as Pick<ChannelInput, K>;
    for (const k of keys) picked[k] = channel[k];
    return picked;
  }, [channel, keys]);
  const [draft, setDraft] = useState(saved);
  const [problems, setProblems] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  // Reset only when this card's own saved fields change, so saving one card keeps another card's edits.
  const savedKey = JSON.stringify(saved);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { setDraft(saved); setProblems([]); }, [savedKey]);
  const dirty = keys.filter(k => !same(draft[k], saved[k])).length;
  return {
    draft, problems, saving, dirty,
    set<F extends K>(key: F, value: ChannelInput[F]) { setDraft(d => ({ ...d, [key]: value })); },
    discard() { setDraft(saved); setProblems([]); },
    async save() {
      setSaving(true);
      const r = await api.call('channels.save', { channel: { ...toInput(channel), ...draft }, expectedUpdatedAt: channel.updatedAt });
      setSaving(false);
      if (!r.ok) { setProblems(r.problems); return; }
      setProblems([]);
      onSaved(r.channel);
      toast('Saved');
    },
  };
}

function ChannelDetail({ overview, channel, onSaved, onRemoved }: { overview: Overview; channel: ChannelView; onSaved: (c: ChannelView) => void; onRemoved: (id: string) => void }) {
  const api = useApi();
  const toast = useToast();
  const [confirm, setConfirm] = useState(false);
  const s = channel.stats;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 text-xl font-semibold"><Icon name="hash" className="size-5 text-muted-foreground" />{channel.name}</h2>
          <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
            {s.today} today · {s.messages} recorded · {s.routed} routed · {s.asked} asked · {s.refused} refused
          </p>
        </div>
      </div>
      {channel.isDefault && (
        <p className="rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
          The default channel is the existing notifications webhook. Questions, completions, stops and failures keep posting there unchanged.
        </p>
      )}
      <RepliesCard channel={channel} startsOn={overview.bot.startsOn} onSaved={onSaved} />
      <WhereCard overview={overview} channel={channel} onSaved={onSaved} />
      <PeopleCard overview={overview} channel={channel} onSaved={onSaved} />
      <CeilingCard overview={overview} channel={channel} onSaved={onSaved} />
      <StartsCard overview={overview} channel={channel} onSaved={onSaved} />
      <KeywordsCard overview={overview} channel={channel} onSaved={onSaved} />
      <WebhookCard channel={channel} onSaved={onSaved} />
      <TryCard channel={channel} />
      {!channel.isDefault && (
        <section className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border px-4 py-3">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold">Remove this channel</h3>
            <p className="text-xs text-muted-foreground">Deletes its settings and its webhook. Messages already recorded stay in the ledger.</p>
          </div>
          <Button variant="danger" size="sm" onClick={() => setConfirm(true)}>Remove #{channel.name}</Button>
        </section>
      )}
      <ConfirmDialog
        open={confirm}
        title={`Remove #${channel.name}?`}
        body={<>Its settings and its webhook are deleted. Messages already recorded stay in the ledger. This cannot be undone.</>}
        confirm="Remove channel"
        onCancel={() => setConfirm(false)}
        onConfirm={async () => {
          setConfirm(false);
          const r = await api.call('channels.remove', { id: channel.id });
          if (r.ok) { onRemoved(channel.id); toast(`Removed #${channel.name}`); } else toast(r.problems.join('; '));
        }}
      />
    </div>
  );
}

const REPLIES = ['unknownSenders'] as const;
function RepliesCard({ channel, startsOn, onSaved }: { channel: ChannelView; startsOn: boolean; onSaved: (c: ChannelView) => void }) {
  const d = useDraft(channel, REPLIES, onSaved);
  return (
    <Card title="Replies" description={startsOn
      ? 'The bot replies in a thread under each message. The owner\'s own message can start a run (see Starting runs); everyone else gets the route it would take.'
      : 'The bot replies in a thread under each message with the route it would take. It starts nothing.'}
      dirty={d.dirty} saving={d.saving} onSave={d.save} onDiscard={d.discard}>
      <Problems problems={d.problems} />
      <Field label="People without a record" hint="Someone on the list who has no People record. In a shared channel their own BB's bot answers them.">
        <Listbox<ChannelView['unknownSenders']>
          label="People without a record"
          value={d.draft.unknownSenders}
          options={[{ value: 'silent', label: 'Stay silent' }, { value: 'dry-run', label: 'Reply with a dry run' }]}
          onChange={v => d.set('unknownSenders', v)}
        />
      </Field>
    </Card>
  );
}

const WHERE = ['name', 'area', 'projectId', 'otherProjectIds', 'discordChannelId'] as const;
function WhereCard({ overview, channel, onSaved }: { overview: Overview; channel: ChannelView; onSaved: (c: ChannelView) => void }) {
  const d = useDraft(channel, WHERE, onSaved);
  const projects = overview.projects.map(p => ({ value: p.id, label: p.name }));
  const others = projects.filter(p => p.value !== d.draft.projectId && !d.draft.otherProjectIds.includes(p.value));
  return (
    <Card title="Where" description="What this channel is for and where its work runs." dirty={d.dirty} saving={d.saving} onSave={d.save} onDiscard={d.discard}>
      <Problems problems={d.problems} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Name"><TextInput value={d.draft.name} onChange={e => d.set('name', e.target.value)} /></Field>
        <Field label="Area" hint="Jev reads this as context"><TextInput value={d.draft.area} onChange={e => d.set('area', e.target.value)} placeholder="What people ask for here" /></Field>
        <Field label="BB project" hint="A route names this project unless a message names another allowed one">
          <Listbox label="BB project" value={d.draft.projectId} options={projects} onChange={v => d.set('projectId', v)} />
        </Field>
        <Field label="Discord channel ID" hint="The bot reads messages from this channel">
          <TextInput className="font-mono" inputMode="numeric" value={d.draft.discordChannelId} onChange={e => d.set('discordChannelId', e.target.value.trim())} placeholder="Not linked" />
        </Field>
        <Field label="Other projects a message may name" wide hint="With project:<name> in the message">
          <div className="flex flex-wrap items-center gap-1.5">
            {d.draft.otherProjectIds.map(id => (
              <Chip key={id} label={overview.projects.find(p => p.id === id)?.name ?? id} onRemove={() => d.set('otherProjectIds', d.draft.otherProjectIds.filter(x => x !== id))} />
            ))}
            {others.length > 0 && (
              <div className="w-44"><Listbox label="Add a project" value="" placeholder="Add a project" options={others} onChange={v => d.set('otherProjectIds', [...d.draft.otherProjectIds, v])} /></div>
            )}
          </div>
        </Field>
      </div>
    </Card>
  );
}

export function SeatPicker({ seats, selected, onToggle }: { seats: Overview['registry']['seats']; selected: string[]; onToggle: (seat: string) => void }) {
  return (
    <div role="group" aria-label="Seats" className="grid gap-1.5 sm:grid-cols-2">
      {seats.map(seat => {
        const on = selected.includes(seat.name);
        return (
          <button key={seat.name} type="button" aria-pressed={on} onClick={() => onToggle(seat.name)}
            className={cx('grid grid-cols-[16px_1fr] items-start gap-x-2.5 rounded-md border px-3 py-2 text-left', on ? 'border-primary/60 bg-primary/5' : 'border-border hover:bg-accent/60')}>
            <span className={cx('mt-0.5 grid size-4 place-items-center rounded border', on ? 'border-primary bg-primary text-primary-foreground' : 'border-border')}>
              {on && <Icon name="check" className="size-3" />}
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-medium">{seat.name}</span>
              <span className="block truncate font-mono text-xs text-muted-foreground">{seat.model} · {seat.effort}</span>
            </span>
          </button>
        );
      })}
    </div>
  );
}

function Chip({ label, onRemove, mono }: { label: string; onRemove: () => void; mono?: boolean }) {
  return (
    <span className={cx('inline-flex h-7 items-center gap-1 rounded-md border border-border bg-muted/50 pl-2 pr-0.5 text-xs', mono && 'font-mono')}>
      {label}
      <button type="button" aria-label={`Remove ${label}`} title="Remove" onClick={onRemove} className="grid size-6 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground">
        <Icon name="x" className="size-3.5" />
      </button>
    </span>
  );
}

const PEOPLE = ['allowedUserIds'] as const;
function PeopleCard({ overview, channel, onSaved }: { overview: Overview; channel: ChannelView; onSaved: (c: ChannelView) => void }) {
  const d = useDraft(channel, PEOPLE, onSaved);
  const [adding, setAdding] = useState('');
  const valid = /^\d{17,20}$/.test(adding);
  const add = () => { if (valid && !d.draft.allowedUserIds.includes(adding)) { d.set('allowedUserIds', [...d.draft.allowedUserIds, adding]); setAdding(''); } };
  return (
    <Card title="Who can use this channel" description="The bot answers only these Discord users. Each person's machine, projects and ceiling are on the People tab."
      dirty={d.dirty} saving={d.saving} onSave={d.save} onDiscard={d.discard}>
      <Problems problems={d.problems} />
      <Field label="Allowed Discord users" wide hint="Everyone here gets a dry run: the route their message would take. Nothing starts.">
        <div className="flex flex-wrap items-center gap-1.5">
          {d.draft.allowedUserIds.map(id => <Chip key={id} mono label={id} onRemove={() => d.set('allowedUserIds', d.draft.allowedUserIds.filter(x => x !== id))} />)}
          <div className="flex w-full gap-1.5 sm:w-auto">
            <TextInput className="font-mono sm:w-52" inputMode="numeric" placeholder="Discord user ID" value={adding} invalid={adding.length > 0 && !valid}
              onChange={e => setAdding(e.target.value.trim())} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); add(); } }} />
            <Button size="md" disabled={!valid} onClick={add}><Icon name="plus" className="size-3.5" />Add</Button>
          </div>
        </div>
      </Field>
    </Card>
  );
}

const CEILING = ['ceiling', 'perUserDailyCap', 'channelDailyCap'] as const;
function CeilingCard({ overview, channel, onSaved }: { overview: Overview; channel: ChannelView; onSaved: (c: ChannelView) => void }) {
  const d = useDraft(channel, CEILING, onSaved);
  const c = d.draft.ceiling;
  const toggle = (seat: string) => d.set('ceiling', { ...c, seats: c.seats.includes(seat) ? c.seats.filter(s => s !== seat) : [...c.seats, seat] });
  const num = (v: string) => Math.max(0, Math.min(500, Math.floor(Number(v) || 0)));
  return (
    <Card title="Ceiling" description="The most a message here can ask for. Only this page changes it; a message never can." dirty={d.dirty} saving={d.saving} onSave={d.save} onDiscard={d.discard}>
      <Problems problems={d.problems} />
      {!overview.registry.ok && <Problems problems={[`Registry: ${overview.registry.error ?? 'unavailable'}`]} />}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Seats it can route to" wide hint="Model and effort come from the routing registry, not from this page">
          <SeatPicker seats={overview.registry.seats} selected={c.seats} onToggle={toggle} />
        </Field>
        <Field label="Permission mode">
          <Listbox label="Permission mode" value={c.permissionMode} options={overview.options.permissionModes.map(m => PERMISSION[m]!)} onChange={v => d.set('ceiling', { ...c, permissionMode: v })} />
        </Field>
        <Field label="Pull request limit" hint="Asked in the run's brief; nothing enforces it. A run has the same permissions as a BB thread.">
          <Listbox label="Pull request limit" value={c.pullRequest} options={PR_LIMIT} onChange={v => d.set('ceiling', { ...c, pullRequest: v })} />
        </Field>
        <Field label="Runs a day per person"><TextInput type="number" min={0} className="tabular-nums" value={d.draft.perUserDailyCap} onChange={e => d.set('perUserDailyCap', num(e.target.value))} /></Field>
        <Field label="Runs a day for the channel"><TextInput type="number" min={0} className="tabular-nums" value={d.draft.channelDailyCap} onChange={e => d.set('channelDailyCap', num(e.target.value))} /></Field>
      </div>
    </Card>
  );
}

const STARTS = ['startWork', 'runsAtOnce', 'maxRunMinutes'] as const;
/**
 * What the owner's message here may start when starting runs from Discord is on. A channel lists no
 * work types until someone picks them, so a channel saved before this card existed starts nothing.
 */
function StartsCard({ overview, channel, onSaved }: { overview: Overview; channel: ChannelView; onSaved: (c: ChannelView) => void }) {
  const d = useDraft(channel, STARTS, onSaved);
  const picked = d.draft.startWork;
  const toggle = (work: string) => d.set('startWork', picked.includes(work) ? picked.filter(w => w !== work) : [...picked, work]);
  const clamp = (v: string, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.floor(Number(v) || lo)));
  const state = overview.bot.startsOn ? 'Starting runs from Discord is on.' : 'Starting runs from Discord is off in the plugin settings, so nothing here starts yet.';
  return (
    <Card title="Starting runs" description={`${state} Only the owner's own typed message starts a run, as an ordinary BB thread on the owner's machine.`} dirty={d.dirty} saving={d.saving} onSave={d.save} onDiscard={d.discard}>
      <Problems problems={d.problems} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Work types a message here can start" wide hint={picked.length ? 'A message that reads as any other work type gets the route and starts nothing' : 'None: this channel starts nothing'}>
          <div role="group" aria-label="Work types to start" className="flex flex-wrap gap-1.5">
            {overview.registry.work.map(w => {
              const on = picked.includes(w.key);
              return (
                <button key={w.key} type="button" aria-pressed={on} onClick={() => toggle(w.key)}
                  className={cx('inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-sm', on ? 'border-primary/60 bg-primary/5' : 'border-border hover:bg-accent/60')}>
                  {on && <Icon name="check" className="size-3.5" />}{w.key}
                </button>
              );
            })}
          </div>
        </Field>
        <Field label="Runs going at once" hint="Counted until a run ends its first turn">
          <TextInput type="number" min={0} max={20} className="tabular-nums" value={d.draft.runsAtOnce} onChange={e => d.set('runsAtOnce', clamp(e.target.value, 0, 20))} />
        </Field>
        <Field label="Longest run, in minutes" hint="A run still going after this is stopped. The plugin setting can only make it shorter.">
          <TextInput type="number" min={5} max={1440} className="tabular-nums" value={d.draft.maxRunMinutes} onChange={e => d.set('maxRunMinutes', clamp(e.target.value, 5, 1440))} />
        </Field>
      </div>
    </Card>
  );
}

const KEYWORDS = ['keywords'] as const;
function KeywordsCard({ overview, channel, onSaved }: { overview: Overview; channel: ChannelView; onSaved: (c: ChannelView) => void }) {
  const d = useDraft(channel, KEYWORDS, onSaved);
  const work = overview.registry.work.map(w => ({ value: w.key, label: w.key, detail: w.seats.join(' + ') }));
  const rows = d.draft.keywords;
  const update = (i: number, patch: Partial<{ word: string; work: string }>) => d.set('keywords', rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <Card title="Keywords" description="A word in a message hints the work type to Jev. As a hashtag (#css) it picks the work outright." dirty={d.dirty} saving={d.saving} onSave={d.save} onDiscard={d.discard}
      action={<Button size="sm" onClick={() => d.set('keywords', [...rows, { word: '', work: '' }])}><Icon name="plus" className="size-3.5" />Add keyword</Button>}>
      <Problems problems={d.problems} />
      {rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No keywords. Jev reads the message on its own.</p>
      ) : (
        <ul className="space-y-1.5">
          {rows.map((r, i) => (
            <li key={i} className="grid grid-cols-[1fr_1fr_28px] items-center gap-2">
              <TextInput aria-label="Keyword" placeholder="migration" value={r.word} onChange={e => update(i, { word: e.target.value })} />
              <Listbox label="Work type" value={r.work} options={work} onChange={v => update(i, { work: v })} placeholder="Work type" />
              <button type="button" aria-label={`Remove ${r.word || 'keyword'}`} title="Remove" onClick={() => d.set('keywords', rows.filter((_, j) => j !== i))}
                className="grid size-7 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"><Icon name="x" /></button>
            </li>
          ))}
        </ul>
      )}
      {d.dirty > 0 && rows.length > 0 && <div className="mt-2"><Button size="sm" variant="ghost" onClick={() => d.set('keywords', [...rows, { word: '', work: '' }])}><Icon name="plus" className="size-3.5" />Add keyword</Button></div>}
    </Card>
  );
}

function WebhookCard({ channel, onSaved }: { channel: ChannelView; onSaved: (c: ChannelView) => void }) {
  const api = useApi();
  const toast = useToast();
  const [url, setUrl] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const write = async (value: string | null) => {
    setBusy(true);
    const r = await api.call('channels.setWebhook', { id: channel.id, url: value });
    setBusy(false);
    if (!r.ok) { setProblems(r.problems); return; }
    setProblems([]); setUrl('');
    onSaved({ ...channel, webhookSet: r.webhookSet });
    toast(value ? 'Webhook saved' : 'Webhook cleared');
  };
  return (
    <Card title="Outbound webhook" description={channel.isDefault ? 'The Discord webhook URL from Settings. Notifications use it.' : 'Where replies for this channel post. Stored as a secret; it is never shown again.'}
      action={channel.webhookSet ? <Badge tone="good"><Icon name="check" className="size-3" />Set</Badge> : <Badge tone="warn">Not set</Badge>}>
      <Problems problems={problems} />
      <div className="flex flex-col gap-2 sm:flex-row">
        <TextInput type="password" autoComplete="off" aria-label="Webhook URL" placeholder={channel.webhookSet ? 'Paste a new URL to replace it' : 'https://discord.com/api/webhooks/…'} value={url} onChange={e => setUrl(e.target.value.trim())} />
        <div className="flex gap-2">
          <Button disabled={!url || busy} onClick={() => write(url)}>{channel.webhookSet ? 'Replace' : 'Save'}</Button>
          {channel.webhookSet && <Button variant="ghost" disabled={busy} onClick={() => write(null)}>Clear</Button>}
        </div>
      </div>
    </Card>
  );
}

function TryCard({ channel }: { channel: ChannelView }) {
  const api = useApi();
  const [text, setText] = useState('');
  const [user, setUser] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TryResult | null>(null);
  const run = async () => {
    setBusy(true);
    try { setResult(await api.call('channels.try', { id: channel.id, text, user })); }
    finally { setBusy(false); }
  };
  const tone = { route: 'good', choose: 'warn', ignore: 'neutral', refused: 'bad' } as const;
  const label = { route: 'Routes', choose: 'Asks', ignore: 'Ignores', refused: 'Refuses' } as const;
  return (
    <Card title="Try a message" description="A dry run through this channel's grammar, Jev and ceiling. Nothing is recorded and nothing starts.">
      <div className="grid gap-3 sm:grid-cols-[1fr_14rem]">
        <Field label="Message">
          <textarea rows={3} value={text} onChange={e => setText(e.target.value)} placeholder="Fix the stale scroll on the runway breakdown #ui-small task:NM-3163"
            onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim()) { e.preventDefault(); void run(); } }}
            className="w-full resize-y rounded-md border border-border bg-background px-2.5 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" />
        </Field>
        <div className="flex flex-col gap-3">
          <Field label="As Discord user" hint="Blank: you, from BB">
            <TextInput className="font-mono" inputMode="numeric" value={user} onChange={e => setUser(e.target.value.trim())} placeholder="Optional" invalid={user.length > 0 && !/^\d{17,20}$/.test(user)} />
          </Field>
          <Button disabled={!text.trim() || busy || (user.length > 0 && !/^\d{17,20}$/.test(user))} onClick={run}><Icon name="play" className="size-3.5" />{busy ? 'Classifying…' : 'Classify'}</Button>
        </div>
      </div>
      {result && (
        <div className="mt-4 space-y-3 border-t border-border pt-4" aria-live="polite">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={tone[result.kind]}>{label[result.kind]}</Badge>
            <span className="font-mono text-sm">{result.headline}</span>
          </div>
          {result.jev.length > 0 && (
            <dl className="grid max-w-md grid-cols-[8rem_1fr_3rem] items-center gap-x-2 gap-y-1 text-xs">
              {result.jev.map(j => (
                <Row key={j.work} label={j.work}>
                  <div className="h-1.5 rounded-full bg-muted"><div className="h-1.5 rounded-full bg-primary" style={{ width: `${Math.round(j.p * 100)}%` }} /></div>
                  <span className="text-right tabular-nums text-muted-foreground">{Math.round(j.p * 100)}%</span>
                </Row>
              ))}
            </dl>
          )}
          <ul className="space-y-0.5 text-xs text-muted-foreground">{result.why.map(w => <li key={w}>· {w}</li>)}</ul>
          {result.commands.map(c => (
            <pre key={c} className="overflow-x-auto rounded-md bg-muted px-3 py-2 font-mono text-xs leading-relaxed">{c} &lt;&lt;'BRIEF'</pre>
          ))}
          {result.commands.length > 0 && <p className="text-xs text-muted-foreground">Phase A prints this command. It does not run it.</p>}
        </div>
      )}
    </Card>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return <><dt className="truncate font-mono">{label}</dt>{children}</>;
}
