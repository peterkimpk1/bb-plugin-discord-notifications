import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ChannelInput } from '../intake/channels.ts';
import type { ChannelView, DirectoryView, Overview, PersonView, TryResult } from '../rpc.ts';
import { useApi, useLoad } from './api.ts';
import { defaultRoute, liveChannels, routeProblems, routeSummary, syncChannels, type ChannelRow, type LiveChannel } from './channel-sync.ts';
import { pickerNote } from './picker.ts';
import { blankPerson } from '../intake/people.ts';
import { effortShown } from '../intake/seat-rules.ts';
import { Badge, Button, ConfirmDialog, ExternalLink, Field, Icon, Listbox, Problems, TextInput, cx, useToast, type Option } from './kit.tsx';

/**
 * The Channels page (NM-3860): the Discord server's own channels, synced from the bot's connection,
 * each with a switch that turns intake on with sane defaults. A route is edited in one drawer with
 * pickers and one Save. No channel id is typed anywhere.
 */

export const TRIGGER: Option<ChannelInput['trigger']>[] = [
  { value: 'mention', label: 'When mentioned', detail: 'A message that mentions the bot, in the channel or in one of its threads' },
  { value: 'every', label: 'Every message', detail: 'A request needs no @; the classifier skips chatter' },
];
export const LEVEL: Option<ChannelInput['level']>[] = [
  { value: 'full', label: 'Everything', detail: 'The route, its reasons, the machine and the BB thread a run started' },
  { value: 'summary', label: 'A summary', detail: 'The state, the route and the task key' },
];

const toInput = (c: ChannelView): ChannelInput => ({
  id: c.id, name: c.name, area: c.area, projectId: c.projectId, otherProjectIds: c.otherProjectIds, discordChannelId: c.discordChannelId,
  keywords: c.keywords, allowedUserIds: c.allowedUserIds, ceiling: c.ceiling,
  perUserDailyCap: c.perUserDailyCap, channelDailyCap: c.channelDailyCap, unknownSenders: c.unknownSenders,
  runsAtOnce: c.runsAtOnce, trigger: c.trigger, level: c.level,
});
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const list = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

/** The Discord channel ids listed on the last visit, kept in this browser only. Nothing depends on it but the "New" badge. */
const SEEN_KEY = 'discord-intake:seen-channels';
function readSeen(): Set<string> | null {
  try { const raw = localStorage.getItem(SEEN_KEY); return raw ? new Set(JSON.parse(raw) as string[]) : null; } catch { return null; }
}
function writeSeen(ids: string[]) {
  try { localStorage.setItem(SEEN_KEY, JSON.stringify(ids)); } catch { /* a private window keeps nothing */ }
}

export function ChannelsPage({ overview, channels, people, selected, onSelect, onSaved, onRemoved, onPersonAdded }: {
  overview: Overview; channels: ChannelView[]; people: PersonView[]; selected: string | null;
  onSelect: (id: string | null) => void; onSaved: (c: ChannelView) => void; onRemoved: (id: string) => void;
  /** A sender added to People from a channel: their record is opened to pick a machine. */
  onPersonAdded: (p: PersonView) => void;
}) {
  const api = useApi();
  const toast = useToast();
  const dir = useLoad(a => a.call('discord.channels', null));
  const [seen] = useState(readSeen);
  const synced = useMemo(() => syncChannels(dir.data ?? null, channels, seen), [dir.data, channels, seen]);
  const ids = liveChannels(dir.data ?? null).map(c => c.id);
  useEffect(() => { if (ids.length) writeSeen(ids); }, [ids.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps
  const [busy, setBusy] = useState<string | null>(null);
  const [off, setOff] = useState<ChannelView | null>(null);
  const open = channels.find(c => c.id === selected) ?? null;
  const live = open ? liveChannels(dir.data ?? null).find(c => c.id === open.discordChannelId) ?? null : null;

  const turnOn = async (c: LiveChannel) => {
    setBusy(c.id);
    try {
      const r = await api.call('channels.save', { channel: defaultRoute(c, channels, overview), expectedUpdatedAt: null });
      if (!r.ok) { toast(r.problems.join('; ')); return; }
      onSaved(r.channel);
      toast(`#${c.name} is on with the defaults`, () => void remove(r.channel, true));
    } finally { setBusy(null); }
  };
  const remove = async (c: ChannelView, quiet = false) => {
    const r = await api.call('channels.remove', { id: c.id });
    if (!r.ok) { toast(r.problems.join('; ')); return; }
    onRemoved(c.id);
    if (!quiet) toast(`Intake is off in #${c.name}`);
  };
  const takeNames = async () => {
    for (const row of synced.renamed) {
      const r = await api.call('channels.save', { channel: { ...toInput(row.route!), name: row.live!.name }, expectedUpdatedAt: row.route!.updatedAt });
      if (r.ok) onSaved(r.channel); else toast(r.problems.join('; '));
    }
  };

  return (
    <div className="flex flex-col gap-4">
      <ServerBar directory={dir.data ?? null} error={dir.error} reloading={dir.data === undefined} onSync={() => void dir.reload()} />
      {(synced.renamed.length > 0 || synced.deleted.length > 0 || synced.fresh.length > 0) && (
        <Changes synced={synced} onTakeNames={() => void takeNames()} onRemove={c => void remove(c)} />
      )}
      {!overview.jevConfigured && <NoKeyNote />}
      {synced.groups.map(g => (
        <section key={g.title} aria-label={g.title}>
          <h3 className="mb-1.5 px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{g.title}</h3>
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
            {g.rows.map(row => (
              <ChannelLine key={row.live!.id} row={row} overview={overview} people={people} busy={busy === row.live!.id}
                onToggle={() => (row.route ? setOff(row.route) : void turnOn(row.live!))}
                onOpen={() => row.route && onSelect(row.route.id)} />
            ))}
          </ul>
        </section>
      ))}
      {synced.unlinked.length > 0 && (
        <section aria-label="Not linked to a Discord channel">
          <h3 className="mb-1.5 px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Not linked to a channel the bot can see</h3>
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border">
            {synced.unlinked.map(r => (
              <li key={r.id}>
                <button type="button" onClick={() => onSelect(r.id)} className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-accent/60">
                  <Icon name="hash" className="text-muted-foreground" />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-center gap-2 text-sm font-medium">{r.name}{r.isDefault && <Badge>Notifications</Badge>}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {r.isDefault ? 'The notifications webhook. Questions, completions, stops and failures post here.' : r.discordChannelId ? 'Its Discord channel is not listed yet.' : 'Link it to a Discord channel to read messages there.'}
                    </span>
                  </span>
                  <Icon name="chevron" className="-rotate-90 text-muted-foreground" />
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      {open && (
        <RouteDrawer key={open.id} overview={overview} channel={open} live={live} people={people} directory={dir.data ?? null}
          onClose={() => onSelect(null)} onSaved={onSaved} onRemove={() => setOff(open)} onPersonAdded={onPersonAdded} />
      )}
      <ConfirmDialog
        open={off !== null}
        title={`Turn intake off in #${off?.name ?? ''}?`}
        body={<>The bot stops reading this channel, and its route ({off ? routeSummary(off, overview) : ''}) is deleted. Messages already recorded stay in the ledger.</>}
        confirm="Turn off"
        onCancel={() => setOff(null)}
        onConfirm={() => { const c = off!; setOff(null); if (selected === c.id) onSelect(null); void remove(c); }}
      />
    </div>
  );
}

/** The server the list comes from, whether it is live, and Sync now. With no list, what to do first. */
function ServerBar({ directory, error, reloading, onSync }: { directory: DirectoryView | null; error: string | null; reloading: boolean; onSync: () => void }) {
  const note = pickerNote(directory, error);
  const servers = directory?.guilds.map(g => g.name) ?? [];
  return (
    <div className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          {note === null || note === 'waiting'
            ? <>Channels in <span className="font-medium text-foreground">{list(servers)}</span>, as Discord has them now. Turn intake on for a channel to have the bot read it.</>
            : 'Channels come from the Discord server the bot is in.'}
        </p>
        {directory && directory.state !== 'off' && (
          <Button size="sm" onClick={onSync} disabled={reloading}><Icon name="undo" className="size-3.5" />Sync now</Button>
        )}
      </div>
      {note === 'error' && <Note tone="warn">The channel list did not load: {error}</Note>}
      {note === 'reading' && <p className="text-xs text-muted-foreground">Reading the server's channels…</p>}
      {note === 'off' && <Steps directory={directory} first="Set the bot token in plugin settings." />}
      {note === 'stopped' && <Note tone="warn">The bot has stopped, so the channel list is not current. The status line above says why.</Note>}
      {note === 'not-online' && <Note tone="info">The bot is connecting. Sync once it is online.</Note>}
      {note === 'waiting' && directory && <Note tone="info">Discord has not sent {directory.waiting === 1 ? 'one of the bot\'s servers' : `${directory.waiting} of the bot's servers`} yet, so some channels may be missing. Sync in a moment.</Note>}
      {note === 'no-text-channels' && <Note tone="info">The bot's server has no text channel it can use. Add one in Discord, then sync.</Note>}
      {note === 'no-server' && directory && <Steps directory={directory} />}
    </div>
  );
}

/** The set-up steps, from no token or no server to a channel the bot reads. */
function Steps({ directory, first }: { directory: DirectoryView | null; first?: string }) {
  return (
    <ol className="list-decimal space-y-1 rounded-md border border-border bg-muted/40 py-3 pl-8 pr-3 text-sm text-muted-foreground">
      {first && <li>{first}</li>}
      <li>
        {directory?.inviteUrl ? <><ExternalLink href={directory.inviteUrl}>Invite the bot</ExternalLink> to your server. </> : 'Invite the bot to your server from the Discord developer portal (OAuth2, bot scope). '}
        You need Manage Server there.
      </li>
      <li>In the developer portal, turn on Message Content Intent on the bot's page.</li>
      <li>Sync, then turn intake on for a channel.</li>
      <li>Open the channel and use Test to send a dry run.</li>
    </ol>
  );
}

function Changes({ synced, onTakeNames, onRemove }: { synced: ReturnType<typeof syncChannels>; onTakeNames: () => void; onRemove: (c: ChannelView) => void }) {
  return (
    <section aria-label="Changed in Discord" className="rounded-lg border border-amber-500/40 bg-amber-500/5 px-4 py-3">
      <h3 className="text-sm font-semibold">Changed in Discord</h3>
      <ul className="mt-2 space-y-2 text-sm">
        {synced.fresh.length > 0 && (
          <li className="flex flex-wrap items-center gap-2">
            <Badge tone="info">New</Badge>
            <span>{list(synced.fresh.map(r => `#${r.live!.name}`))}. Intake is off until you turn it on.</span>
          </li>
        )}
        {synced.renamed.length > 0 && (
          <li className="flex flex-wrap items-center gap-2">
            <Badge tone="warn">Renamed</Badge>
            <span className="min-w-0">{list(synced.renamed.map(r => `#${r.renamedFrom} is now #${r.live!.name}`))}. The bot still reads {synced.renamed.length === 1 ? 'it' : 'them'}.</span>
            <Button size="sm" onClick={onTakeNames}>Use Discord's {synced.renamed.length === 1 ? 'name' : 'names'}</Button>
          </li>
        )}
        {synced.deleted.map(c => (
          <li key={c.id} className="flex flex-wrap items-center gap-2">
            <Badge tone="bad">Deleted</Badge>
            <span className="min-w-0">#{c.name} is gone from Discord. Its route reads nothing.</span>
            <Button size="sm" variant="danger" onClick={() => onRemove(c)}>Remove route</Button>
          </li>
        ))}
      </ul>
    </section>
  );
}

function ChannelLine({ row, overview, people, busy, onToggle, onOpen }: {
  row: ChannelRow; overview: Overview; people: PersonView[]; busy: boolean; onToggle: () => void; onOpen: () => void;
}) {
  const c = row.live!;
  const r = row.route;
  const top = r ? routeProblems(toInput(r), c, overview, people, null)[0]
    : c.missing.includes('View Channel') ? { tone: 'bad' as const, text: 'The bot cannot see this channel. Allow it View Channel in Discord to turn intake on.' }
    : c.missing.length ? { tone: 'bad' as const, text: `The bot is missing ${list(c.missing)} here` } : undefined;
  const name = c.label;
  return (
    <li className="flex items-center gap-3 px-3 py-2.5">
      <Switch on={!!r} label={`Intake in ${name}`} disabled={busy || (!r && c.missing.includes('View Channel'))} onChange={onToggle} />
      <button type="button" onClick={onOpen} disabled={!r} className={cx('flex min-w-0 flex-1 items-center gap-3 text-left', r && 'rounded hover:bg-accent/60')}>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2 text-sm font-medium">
            <span className="truncate">{name}</span>
            {c.kind === 'announcement' && <Badge>Announcement</Badge>}
            {r?.isDefault && <Badge>Notifications</Badge>}
            {row.fresh && <Badge tone="info">New</Badge>}
            {row.renamedFrom && <span className="text-xs font-normal text-muted-foreground">was #{row.renamedFrom}</span>}
          </span>
          <span className="block truncate text-xs text-muted-foreground">{r ? routeSummary(r, overview) : 'Intake off'}</span>
          {top && <span className={cx('mt-0.5 flex items-center gap-1 text-xs', top.tone === 'bad' ? 'text-destructive' : 'text-amber-600 dark:text-amber-400')}><Icon name="alert" className="size-3" />{top.text}</span>}
        </span>
        {r && <Icon name="chevron" className="-rotate-90 text-muted-foreground" />}
      </button>
    </li>
  );
}

function Switch({ on, label, disabled, onChange }: { on: boolean; label: string; disabled?: boolean; onChange: () => void }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} title={on ? 'Turn intake off' : 'Turn intake on'} disabled={disabled} onClick={onChange}
      className={cx('relative h-5 w-9 shrink-0 rounded-full border transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50',
        on ? 'border-primary bg-primary' : 'border-border bg-muted')}>
      <span className={cx('absolute left-0 top-0.5 size-3.5 rounded-full bg-background shadow transition-transform', on ? 'translate-x-4' : 'translate-x-0.5')} />
    </button>
  );
}

function Segmented<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: Option<T>[]; onChange: (v: T) => void }) {
  const detail = options.find(o => o.value === value)?.detail;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <div role="radiogroup" aria-label={label} className="inline-flex w-fit rounded-md border border-border p-0.5">
        {options.map(o => (
          <button key={o.value} type="button" role="radio" aria-checked={o.value === value} onClick={() => onChange(o.value)}
            className={cx('h-7 rounded px-2.5 text-xs', o.value === value ? 'bg-primary text-primary-foreground' : 'text-muted-foreground hover:bg-accent hover:text-foreground')}>
            {o.label}
          </button>
        ))}
      </div>
      {detail && <span className="text-xs text-muted-foreground">{detail}</span>}
    </div>
  );
}

/** One route, edited in one drawer with one Save; Test runs a dry run through it. */
function RouteDrawer({ overview, channel, live, people, directory, onClose, onSaved, onRemove, onPersonAdded }: {
  overview: Overview; channel: ChannelView; live: LiveChannel | null; people: PersonView[]; directory: DirectoryView | null;
  onClose: () => void; onSaved: (c: ChannelView) => void; onRemove: () => void; onPersonAdded: (p: PersonView) => void;
}) {
  const api = useApi();
  const toast = useToast();
  const saved = useMemo(() => toInput(channel), [channel]);
  const [draft, setDraft] = useState(saved);
  const [tab, setTab] = useState<'route' | 'test'>('route');
  const [problems, setProblems] = useState<string[]>([]);
  const [saving, setSaving] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const dirty = !same(draft, saved);
  const set = <K extends keyof ChannelInput>(k: K, v: ChannelInput[K]) => setDraft(d => ({ ...d, [k]: v }));
  const issues = routeProblems(draft, live, overview, people, directory?.user ?? null);
  const blocking = issues.filter(i => i.blocks);
  const close = () => (dirty ? setConfirmClose(true) : onClose());
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') close(); };
    document.addEventListener('keydown', onKey);
    ref.current?.focus();
    return () => document.removeEventListener('keydown', onKey);
  });
  const save = async () => {
    setSaving(true);
    try {
      const r = await api.call('channels.save', { channel: draft, expectedUpdatedAt: channel.updatedAt });
      if (!r.ok) { setProblems(r.problems); return; }
      setProblems([]);
      onSaved(r.channel);
      toast(`Saved #${r.channel.name}`);
    } finally { setSaving(false); }
  };
  const projects = overview.projects.map(p => ({ value: p.id, label: p.name }));
  const others = projects.filter(p => p.value !== draft.projectId && !draft.otherProjectIds.includes(p.value));
  const linkable = liveChannels(directory).map(c => ({ value: c.id, label: c.label, group: c.category ?? c.guild, detail: c.missing.length ? `Missing ${c.missing.join(', ')}` : 'Ready' }));

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/30" onPointerDown={e => { if (e.target === e.currentTarget) close(); }}>
      <div ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={`Route for #${channel.name}`}
        className="flex h-full w-full max-w-xl flex-col border-l border-border bg-background text-foreground shadow-xl focus:outline-none">
        <header className="flex items-start justify-between gap-3 border-b border-border px-4 py-3">
          <div className="min-w-0">
            <h2 className="flex items-center gap-2 text-base font-semibold"><Icon name="hash" className="text-muted-foreground" /><span className="truncate">{live?.name || channel.name}</span></h2>
            <p className="text-xs text-muted-foreground tabular-nums">
              {live ? `${live.category ?? 'No category'} · ${live.kind === 'announcement' ? 'Announcement channel' : 'Text channel'}` : channel.isDefault ? 'Notifications channel' : 'Not linked'}
              {' · '}{channel.stats.today} today · {channel.stats.messages} recorded
            </p>
          </div>
          <Button size="sm" variant="ghost" aria-label="Close" onClick={close}><Icon name="x" /></Button>
        </header>
        <div role="tablist" aria-label="Route" className="flex gap-1 border-b border-border px-4">
          {(['route', 'test'] as const).map(t => (
            <button key={t} type="button" role="tab" aria-selected={tab === t} onClick={() => setTab(t)}
              className={cx('-mb-px h-9 border-b-2 px-3 text-sm', tab === t ? 'border-primary font-medium' : 'border-transparent text-muted-foreground hover:text-foreground')}>
              {t === 'route' ? 'Route' : 'Test'}
            </button>
          ))}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
          {tab === 'test' ? <TryPanel channel={channel} /> : (
            <div className="flex flex-col gap-4">
              <Problems problems={problems} />
              {issues.length > 0 && (
                <ul className="space-y-1.5">
                  {issues.map(i => (
                    <li key={i.text} className={cx('flex gap-2 rounded-md border px-3 py-2 text-xs', i.tone === 'bad' ? 'border-destructive/40 bg-destructive/5 text-destructive' : 'border-amber-500/40 bg-amber-500/10 text-muted-foreground')}>
                      <Icon name="alert" className="mt-px size-3.5" />{i.text}
                    </li>
                  ))}
                </ul>
              )}
              {!live && !channel.isDefault && (
                <Field label="Discord channel" hint="The bot reads messages from this channel">
                  <Listbox label="Discord channel" value={draft.discordChannelId} placeholder="Pick a channel" options={linkable} onChange={v => set('discordChannelId', v)} />
                </Field>
              )}
              <Field label="BB project" hint="Runs start in this project unless a message names another one allowed here">
                <Listbox label="BB project" value={draft.projectId} options={projects} invalid={!draft.projectId} onChange={v => set('projectId', v)} />
              </Field>
              <div className="flex min-w-0 flex-col gap-1">
                <span className="text-xs font-medium text-muted-foreground">Other projects a message may name</span>
                <div className="flex flex-wrap items-center gap-1.5">
                  {draft.otherProjectIds.map(id => <Chip key={id} label={overview.projects.find(p => p.id === id)?.name ?? id} onRemove={() => set('otherProjectIds', draft.otherProjectIds.filter(x => x !== id))} />)}
                  {others.length > 0 && <div className="w-44"><Listbox label="Add a project" value="" placeholder="Add a project" options={others} onChange={v => set('otherProjectIds', [...draft.otherProjectIds, v])} /></div>}
                </div>
                <span className="text-xs text-muted-foreground">With project:&lt;name&gt; in the message</span>
              </div>
              <WhoIsHere overview={overview} people={people} unknown={draft.unknownSenders}
                senders={(directory?.senders ?? []).filter(x => x.channelId === draft.discordChannelId)} onPersonAdded={onPersonAdded} />
              <div className="grid gap-4 sm:grid-cols-2">
                <Segmented label="Answers" value={draft.trigger} options={TRIGGER} onChange={v => set('trigger', v)} />
                <Segmented label="Replies show" value={draft.level} options={LEVEL} onChange={v => set('level', v)} />
              </div>
              <details className="rounded-md border border-border">
                <summary className="cursor-pointer select-none px-3 py-2 text-sm font-medium">More options</summary>
                <div className="flex flex-col gap-4 border-t border-border px-3 py-3">
                  <Field label="Context for the classifier" hint="One line Jev reads about what people ask for here">
                    <TextInput value={draft.area} onChange={e => set('area', e.target.value)} placeholder="Shopify storefront and checkout" />
                  </Field>
                  <Field label="Seats it can route to" hint="Each seat's model and effort are on the Seats tab">
                    <SeatPicker seats={overview.registry.seats} selected={draft.ceiling.seats}
                      onToggle={s => set('ceiling', { ...draft.ceiling, seats: draft.ceiling.seats.includes(s) ? draft.ceiling.seats.filter(x => x !== s) : [...draft.ceiling.seats, s] })} />
                  </Field>
                  <Keywords overview={overview} value={draft.keywords} onChange={v => set('keywords', v)} />
                  <Segmented label="Someone not in People" value={draft.unknownSenders}
                    options={[{ value: 'silent', label: 'Stay silent', detail: 'In a shared channel their own BB\'s bot answers them' }, { value: 'dry-run', label: 'Dry run', detail: 'They get the route their message would take' }]}
                    onChange={v => set('unknownSenders', v)} />
                  {live && !channel.isDefault && (
                    <Field label="Discord channel" hint="Move this route to another channel">
                      <Listbox label="Discord channel" value={draft.discordChannelId} options={linkable} onChange={v => set('discordChannelId', v)} />
                    </Field>
                  )}
                  <Webhook channel={channel} onSaved={onSaved} />
                  {!channel.isDefault && (
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs text-muted-foreground">Turning intake off deletes this route. Recorded messages stay.</span>
                      <Button size="sm" variant="danger" onClick={onRemove}>Turn intake off</Button>
                    </div>
                  )}
                </div>
              </details>
            </div>
          )}
        </div>
        {tab === 'route' && (
          <footer className="flex items-center justify-end gap-2 border-t border-border px-4 py-3">
            {dirty && <span className="mr-auto flex items-center gap-1.5 text-xs text-muted-foreground"><span className="size-1.5 rounded-full bg-amber-500" />Not saved</span>}
            <Button variant="ghost" disabled={!dirty || saving} onClick={() => { setDraft(saved); setProblems([]); }}>Discard</Button>
            <Button variant="primary" disabled={!dirty || saving || blocking.length > 0} onClick={() => void save()}>{saving ? 'Saving…' : 'Save'}</Button>
          </footer>
        )}
      </div>
      <ConfirmDialog open={confirmClose} title="Discard changes?" body="This route has changes that are not saved." confirm="Discard"
        onCancel={() => setConfirmClose(false)} onConfirm={() => { setConfirmClose(false); onClose(); }} />
    </div>
  );
}

/**
 * Who posts in this channel, as the gateway saw them, and what the bot does for each. Who is answered
 * is set per person on the People page, the same in every channel (Peter, 2026-12-14): the owner,
 * and anyone with a People record. Anyone else gets silence or a dry run, as the channel says, so a
 * collaborator with their own BB is answered by their own bot.
 */
function WhoIsHere({ overview, people, unknown, senders, onPersonAdded }: {
  overview: Overview; people: PersonView[]; unknown: ChannelInput['unknownSenders'];
  senders: DirectoryView['senders']; onPersonAdded: (p: PersonView) => void;
}) {
  const api = useApi();
  const [adding, setAdding] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const machine = (p: PersonView) => {
    const host = overview.hosts.find(h => h.id === p.hostId);
    if (!host) return { tone: 'warn' as const, text: 'No machine in People, so their requests start nothing' };
    if (host.status !== 'connected') return { tone: 'warn' as const, text: `${host.name} is offline, so their requests start nothing until it is back` };
    return { tone: 'ok' as const, text: `Starts runs on ${host.name}` };
  };
  const add = async (id: string, name: string) => {
    setAdding(id);
    try {
      const r = await api.call('people.save', { person: blankPerson(id, name), expectedUpdatedAt: null });
      if (r.ok) { setProblem(null); onPersonAdded(r.person); } else setProblem(r.problems.join('; '));
    } finally { setAdding(null); }
  };
  const owner = people.find(p => p.isOwner);
  const others = senders.filter(x => x.id !== owner?.discordUserId);
  const off = !overview.bot.startsOn ? 'Starting runs from Discord is off, so everyone gets dry runs.'
    : !overview.bot.collaboratorStarts.on ? 'Only your messages start runs; collaborators in People get dry runs.' : null;
  const row = (key: string, name: ReactNode, detail: ReactNode, tone: 'ok' | 'warn' | 'muted', action?: ReactNode) => (
    <li key={key} className="flex items-center gap-2 px-3 py-2">
      <span className="min-w-0 flex-1">
        <span className="flex items-center gap-2 text-sm">{name}</span>
        <span className={cx('block text-xs', tone === 'warn' ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground')}>{detail}</span>
      </span>
      {action}
    </li>
  );
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs font-medium text-muted-foreground">Who posts here</span>
      <ul className="divide-y divide-border rounded-md border border-border" aria-label="Who posts here">
        {owner ? row('owner', <>{owner.name}<Badge>You</Badge></>, machine(owner).text, machine(owner).tone === 'warn' ? 'warn' : 'muted')
          : row('owner', 'You', 'No People record yet, so your messages start nothing. Add yourself on the People tab.', 'warn')}
        {others.map(x => {
          if (x.bot) return row(x.id, <>{x.name}<Badge>Bot</Badge></>, 'Another bot. A collaborator running their own BB answers their own messages through it.', 'muted');
          const p = people.find(q => q.discordUserId === x.id);
          if (p) { const m = machine(p); return row(x.id, p.name, m.text, m.tone === 'warn' ? 'warn' : 'muted'); }
          return row(x.id, x.name, unknown === 'dry-run' ? 'Not in People, so they get dry runs here.' : 'Not in People, so the bot stays silent for them. Their own BB can answer them.', 'muted',
            <Button size="sm" disabled={adding !== null} onClick={() => void add(x.id, x.name)}><Icon name="plus" className="size-3.5" />Add to People</Button>);
        })}
      </ul>
      {others.length === 0 && <span className="text-xs text-muted-foreground">Nobody else has posted here in the last 30 days.</span>}
      {problem && <span className="text-xs text-destructive">{problem}</span>}
      <span className="text-xs text-muted-foreground">The bot answers you and everyone in People, in every channel. {off ?? 'Add someone to People to run their requests on a machine you pick.'}</span>
    </div>
  );
}

function Keywords({ overview, value, onChange }: { overview: Overview; value: ChannelInput['keywords']; onChange: (v: ChannelInput['keywords']) => void }) {
  const work = overview.registry.work.map(w => ({ value: w.key, label: w.key, detail: w.seats.join(' + ') }));
  const update = (i: number, patch: Partial<{ word: string; work: string }>) => onChange(value.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="text-xs font-medium text-muted-foreground">Keywords</span>
      {value.map((r, i) => (
        <div key={i} className="grid grid-cols-[1fr_1fr_28px] items-center gap-2">
          <TextInput aria-label="Keyword" placeholder="migration" value={r.word} invalid={r.word.trim().length < 2} onChange={e => update(i, { word: e.target.value })} />
          <Listbox label="Work type" value={r.work} options={work} invalid={!r.work} onChange={v => update(i, { work: v })} placeholder="Work type" />
          <button type="button" aria-label={`Remove ${r.word || 'keyword'}`} onClick={() => onChange(value.filter((_, j) => j !== i))}
            className="grid size-7 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"><Icon name="x" /></button>
        </div>
      ))}
      <div><Button size="sm" variant="ghost" onClick={() => onChange([...value, { word: '', work: '' }])}><Icon name="plus" className="size-3.5" />Add keyword</Button></div>
      <span className="text-xs text-muted-foreground">A word hints the work type to Jev. As a hashtag at the end of a message it picks the work outright.</span>
    </div>
  );
}

function Webhook({ channel, onSaved }: { channel: ChannelView; onSaved: (c: ChannelView) => void }) {
  const api = useApi();
  const toast = useToast();
  const [url, setUrl] = useState('');
  const [problems, setProblems] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const write = async (value: string | null) => {
    setBusy(true);
    try {
      const r = await api.call('channels.setWebhook', { id: channel.id, url: value });
      if (!r.ok) { setProblems(r.problems); return; }
      setProblems([]); setUrl('');
      onSaved({ ...channel, webhookSet: r.webhookSet });
      toast(value ? 'Webhook saved' : 'Webhook cleared');
    } finally { setBusy(false); }
  };
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <span className="flex items-center gap-2 text-xs font-medium text-muted-foreground">
        Outbound webhook {channel.webhookSet ? <Badge tone="good">Set</Badge> : <Badge>Not set</Badge>}
      </span>
      <Problems problems={problems} />
      <div className="flex flex-col gap-2 sm:flex-row">
        <TextInput type="password" autoComplete="off" aria-label="Webhook URL" placeholder={channel.webhookSet ? 'Paste a new URL to replace it' : 'https://discord.com/api/webhooks/…'} value={url} onChange={e => setUrl(e.target.value.trim())} />
        <div className="flex gap-2">
          <Button disabled={!url || busy} onClick={() => void write(url)}>{channel.webhookSet ? 'Replace webhook' : 'Save webhook'}</Button>
          {channel.webhookSet && <Button variant="ghost" disabled={busy} onClick={() => void write(null)}>Clear</Button>}
        </div>
      </div>
      <span className="text-xs text-muted-foreground">{channel.isDefault ? 'Notifications post here. Stored as a secret, never shown again.' : 'Optional. Stored as a secret, never shown again.'}</span>
    </div>
  );
}

function TryPanel({ channel }: { channel: ChannelView }) {
  const api = useApi();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<TryResult | null>(null);
  const run = async () => {
    setBusy(true);
    try { setResult(await api.call('channels.try', { id: channel.id, text, user: '' })); }
    finally { setBusy(false); }
  };
  const tone = { route: 'good', choose: 'warn', ignore: 'neutral', refused: 'bad' } as const;
  const label = { route: 'Routes', choose: 'Asks', ignore: 'Ignores', refused: 'Refuses' } as const;
  const title = result?.commands[0]?.match(/--title '([^']*)'/)?.[1] ?? null;
  return (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-muted-foreground">A dry run of a message through this route. Nothing is recorded and nothing starts.</p>
      <Field label="Message">
        <textarea rows={3} value={text} onChange={e => setText(e.target.value)} placeholder="Fix the stale scroll on the runway breakdown"
          onKeyDown={e => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey) && text.trim()) { e.preventDefault(); void run(); } }}
          className="w-full resize-y rounded-md border border-border bg-background px-2.5 py-2 text-sm placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" />
      </Field>
      <div><Button disabled={!text.trim() || busy} onClick={() => void run()}><Icon name="play" className="size-3.5" />{busy ? 'Testing…' : 'Test'}</Button></div>
      {result && (
        <div className="space-y-3 border-t border-border pt-3" aria-live="polite">
          <div className="flex flex-wrap items-center gap-2">
            <Badge tone={tone[result.kind]}>{label[result.kind]}</Badge>
            <span className="font-mono text-sm">{result.headline}</span>
          </div>
          {title && <p className="text-sm">Run title: <span className="font-medium">{title}</span></p>}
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
        </div>
      )}
    </div>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return <><dt className="truncate font-mono">{label}</dt>{children}</>;
}

/** What changes without the TypeSafe key, said once on the Channels page. */
export function NoKeyNote() {
  return (
    <Note tone="info">
      <span className="font-medium text-foreground">No TypeSafe key.</span> Hashtags, keywords and learned rules route as before. Nothing reads what a plain message means, so it gets a channel's kinds of work to pick from. The text check for merge, deploy and production words still runs on every message.
    </Note>
  );
}

function Note({ tone, children }: { tone: 'warn' | 'info'; children: ReactNode }) {
  return <p className={cx('rounded-md border px-3 py-2 text-xs text-muted-foreground', tone === 'warn' ? 'border-amber-500/40 bg-amber-500/10' : 'border-border bg-muted/40')}>{children}</p>;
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
              <span className="block truncate font-mono text-xs text-muted-foreground">{seat.model} · {effortShown(seat.effort)}</span>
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
