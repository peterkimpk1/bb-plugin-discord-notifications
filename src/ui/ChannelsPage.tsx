import { useEffect, useId, useMemo, useState, type ReactNode } from 'react';
import type { ChannelInput } from '../intake/channels.ts';
import type { ChannelView, DirectoryView, Overview, TryResult } from '../rpc.ts';
import { useApi, useLoad } from './api.ts';
import { current, pickerNote, pickerOptions } from './picker.ts';
import { effortShown } from '../intake/seat-rules.ts';
import { Badge, Button, Card, ConfirmDialog, ExternalLink, Field, Icon, Listbox, Problems, TextInput, cx, useToast, type Option } from './kit.tsx';

export const PERMISSION: Record<string, Option<'accept-edits' | 'auto' | 'full'>> = {
  'accept-edits': { value: 'accept-edits', label: 'Accept edits', detail: 'Edits files; asks before other commands' },
  auto: { value: 'auto', label: 'Auto', detail: 'Runs what the provider judges safe' },
  full: { value: 'full', label: 'Full', detail: 'Runs any command without asking' },
};
export const TRIGGER: Option<ChannelInput['trigger']>[] = [
  { value: 'mention', label: 'Only when mentioned', detail: 'A message that mentions the bot, in the channel or in one of its threads' },
  { value: 'every', label: 'Every message', detail: 'A message from someone on the list, whether or not it mentions the bot' },
];
export const LEVEL: Option<ChannelInput['level']>[] = [
  { value: 'full', label: 'Everything', detail: 'The route, its reasons, the machine and the BB thread a run started' },
  { value: 'summary', label: 'A summary', detail: 'The state, the route and the task key' },
];
export const PR_LIMIT: Option<'none' | 'draft' | 'ready'>[] = [
  { value: 'none', label: 'No pull request', detail: 'The brief asks for commits on the branch only' },
  { value: 'draft', label: 'Draft pull request', detail: 'The brief asks for a draft at most' },
  { value: 'ready', label: 'Ready pull request', detail: 'The brief asks for a ready pull request at most' },
];

const toInput = (c: ChannelView): ChannelInput => ({
  id: c.id, name: c.name, area: c.area, projectId: c.projectId, otherProjectIds: c.otherProjectIds, discordChannelId: c.discordChannelId,
  keywords: c.keywords, allowedUserIds: c.allowedUserIds, ceiling: c.ceiling,
  perUserDailyCap: c.perUserDailyCap, channelDailyCap: c.channelDailyCap, unknownSenders: c.unknownSenders,
  runsAtOnce: c.runsAtOnce, trigger: c.trigger, level: c.level,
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
      ceiling: { seats: [], permissionMode: 'accept-edits', pullRequest: 'draft' }, perUserDailyCap: 3, channelDailyCap: 10, unknownSenders: 'silent', runsAtOnce: 1, trigger: 'mention', level: 'full',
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
      <RepliesCard overview={overview} channel={channel} onSaved={onSaved} />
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

const REPLIES = ['trigger', 'level', 'unknownSenders'] as const;
function RepliesCard({ overview, channel, onSaved }: { overview: Overview; channel: ChannelView; onSaved: (c: ChannelView) => void }) {
  const d = useDraft(channel, REPLIES, onSaved);
  const bot = overview.bot.user ? `@${overview.bot.user}` : 'the bot';
  return (
    <Card title="Replies" description={overview.bot.startsOn
      ? `The bot reacts to a message as soon as it reads it, then replies in a thread under it. ${overview.bot.collaboratorStarts.on ? 'The owner\'s and collaborators\' own messages' : 'The owner\'s own message'} can start a run (see Starting runs); everyone else gets the route it would take.`
      : 'The bot reacts to a message as soon as it reads it, then replies in a thread under it with the route it would take. It starts nothing.'}
      dirty={d.dirty} saving={d.saving} onSave={d.save} onDiscard={d.discard}>
      <Problems problems={d.problems} />
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Answers" hint={d.draft.trigger === 'mention' ? `Mention ${bot}, the bot's user. Mentioning one of its roles does not count.` : 'Every message from someone on the list, mentioned or not'}>
          <Listbox<ChannelView['trigger']> label="Answers" value={d.draft.trigger} options={TRIGGER} onChange={v => d.set('trigger', v)} />
        </Field>
        <Field label="Replies show" hint={d.draft.level === 'summary' ? 'No reasons, machine names, BB thread names, repository paths or file names' : 'Use a summary in a channel people outside the team can read'}>
          <Listbox<ChannelView['level']> label="Replies show" value={d.draft.level} options={LEVEL} onChange={v => d.set('level', v)} />
        </Field>
        <Field label="People without a record" hint="Someone on the list who has no People record. In a shared channel their own BB's bot answers them.">
          <Listbox<ChannelView['unknownSenders']>
            label="People without a record"
            value={d.draft.unknownSenders}
            options={[{ value: 'silent', label: 'Stay silent' }, { value: 'dry-run', label: 'Reply with a dry run' }]}
            onChange={v => d.set('unknownSenders', v)}
          />
        </Field>
      </div>
      {!overview.jevConfigured && <NoKeyNote every={d.draft.trigger === 'every'} />}
    </Card>
  );
}

/** What changes without the TypeSafe key, said once on the Channels page and once on the Intake page. */
export function NoKeyNote({ every }: { every?: boolean }) {
  return (
    <Note tone="info">
      <span className="font-medium text-foreground">No TypeSafe key.</span> Hashtags, keywords and learned rules route as before. Nothing reads what a plain message means, so it gets this channel's kinds of work to pick from. Without the key there is also no reading of whether a request touches production or needs a decision first. The text check for merge, deploy and production words still runs on every message.
      {every && ' In a channel that answers every message, only a message with a hashtag, a keyword or a mention of the bot is answered.'}
    </Note>
  );
}

function Note({ tone, children }: { tone: 'warn' | 'info'; children: ReactNode }) {
  return (
    <p className={cx('mt-3 rounded-md border px-3 py-2 text-xs text-muted-foreground', tone === 'warn' ? 'border-amber-500/40 bg-amber-500/10' : 'border-border bg-muted/40')}>
      {children}
    </p>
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
        <ChannelPicker value={d.draft.discordChannelId} onChange={id => d.set('discordChannelId', id)} />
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

/**
 * The Discord channel this one reads, picked from the channels the bot can see, with what the bot
 * lacks in each. The plugin reads the list from its own Discord connection; the page gets names and
 * missing permissions, never the token. Picking only changes the draft: the Where card's Save saves it.
 */
function ChannelPicker({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const dir = useLoad(api => api.call('discord.channels', null));
  const d = dir.data;
  // Only a running session's channels are read: what a stopped or connecting bot kept is not current.
  const all = (current(d) ? d.guilds : []).flatMap(g => g.channels.map(c => ({ ...c, guild: g.name })));
  const options: Option<string>[] = pickerOptions(d);
  const note = pickerNote(d, dir.error);
  const picked = all.find(c => c.id === value) ?? null;
  const typed = (
    <Field label={options.length ? 'Or type the channel ID' : 'Discord channel ID'} hint="In Discord, turn on Developer Mode, right-click the channel and choose Copy Channel ID">
      <TextInput className="font-mono" inputMode="numeric" value={value} onChange={e => onChange(e.target.value.trim())} placeholder="Not linked" />
    </Field>
  );
  return (
    <div className="flex min-w-0 flex-col gap-3 sm:col-span-2">
      {options.length > 0 && (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Discord channel" hint="The bot reads messages from this channel">
            <Listbox label="Discord channel" value={picked ? value : ''} placeholder={value ? 'Not one the bot can see' : 'Pick a channel'} options={options} onChange={onChange} />
          </Field>
          {typed}
        </div>
      )}
      {d && options.length > 0 && value && <Visibility channel={picked} id={value} bot={d.user} needed={d.needed} />}
      {d && options.length > 0 && d.waiting > 0 && <Waiting count={d.waiting} />}
      {note && (
        <>
          <div className="grid gap-3 sm:grid-cols-2">{typed}</div>
          {note === 'error' ? <Note tone="warn">The list of channels the bot can see did not load: {dir.error}</Note>
            : note === 'reading' || !d ? <p className="text-xs text-muted-foreground">Reading the channels the bot can see…</p>
              : note === 'off' ? <Note tone="info">The bot is off, so there is no list of the channels it can see. Set the bot token in plugin settings, or type the channel ID.</Note>
                : note === 'stopped' ? <Note tone="warn">The bot has stopped, so the channels it can see are not known. The Intake page says why. Type the channel ID, or reload once the bot is online.</Note>
                  : note === 'not-online' ? <Note tone="info">The bot is not online yet, so the channels it can see are not known. Type the channel ID, or reload once it is online.</Note>
                  : note === 'waiting' ? <Waiting count={d.waiting} />
                    : note === 'no-text-channels' ? <Note tone="info">The bot is in {list(d.guilds.map(g => g.name))}, and none of {d.guilds.length === 1 ? 'it has' : 'them has'} a text channel it can use. Add a text channel there, or invite the bot to another server.</Note>
                      : <NoServer directory={d} />}
        </>
      )}
      {d && d.state !== 'off' && (
        <div><Button size="sm" variant="ghost" onClick={() => void dir.reload()}><Icon name="undo" className="size-3.5" />Reload the list</Button></div>
      )}
    </div>
  );
}

/** Discord listed servers in READY and has not sent them yet: their channels are not known. */
function Waiting({ count }: { count: number }) {
  return <Note tone="info">Discord has not sent {count === 1 ? 'one of the bot\'s servers' : `${count} of the bot's servers`} yet, so {count === 1 ? 'its' : 'their'} channels are not listed. Reload the list in a moment, or type the channel ID.</Note>;
}

/** Whether the bot can work in the picked channel, and how to fix it in Discord when it cannot. */
function Visibility({ channel, id, bot, needed }: { channel: { label: string; guild: string; missing: string[] } | null; id: string; bot: string | null; needed: string[] }) {
  const who = bot ? `@${bot}` : 'the bot';
  const fix = (allow: string[]) => (
    <>In Discord, open the channel's settings: Edit Channel, then Permissions, then Add members or roles. Add {who} or one of its roles, allow {list(allow)}, and save.</>
  );
  if (!channel) {
    return (
      <Note tone="warn">
        <span className="font-medium text-foreground">{who} cannot see channel {id}.</span> If it is a private channel, {fix(needed)} If it is in another server, invite the bot there first.
      </Note>
    );
  }
  if (channel.missing.length === 0) {
    return <p className="flex items-center gap-2 text-xs text-muted-foreground"><Badge tone="good"><Icon name="check" className="size-3" />Ready</Badge>{who} can read {channel.label} in {channel.guild}, react, and reply in threads.</p>;
  }
  const hidden = channel.missing.includes('View Channel');
  return (
    <Note tone="warn">
      <span className="font-medium text-foreground">{hidden ? `${who} cannot see ${channel.label}.` : `${who} cannot work in ${channel.label} yet.`}</span>{' '}
      Missing: {list(channel.missing)}. {fix(channel.missing)}
    </Note>
  );
}

/** The bot is online and in no server: the invite steps. The link asks for the bot scope and the permissions it needs. */
function NoServer({ directory }: { directory: DirectoryView }) {
  return (
    <div className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-muted-foreground">
      <p className="font-medium text-foreground">The bot is in no server yet.</p>
      <ol className="mt-1 list-decimal space-y-0.5 pl-4">
        {directory.inviteUrl
          ? <li><ExternalLink href={directory.inviteUrl}>Open the invite link</ExternalLink>. It asks for the bot scope and the permissions the bot needs.</li>
          : <li>In the Discord developer portal, open the bot's application, then OAuth2. In the URL Generator tick the <span className="font-medium text-foreground">bot</span> scope and these permissions: {list(directory.needed)}. Open the URL it makes.</li>}
        <li>Pick your server and choose Authorize. You need the Manage Server permission there.</li>
        <li>In the developer portal, open the application's Bot page and turn on Message Content Intent under Privileged Gateway Intents. The bot needs it in every setup. Without it the bot stops and says so.</li>
        <li>Come back and reload the list. The server's channels show up once the bot has joined.</li>
      </ol>
    </div>
  );
}

const list = (items: string[]) => (items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`);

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
        <Field label="Seats it can route to" wide hint="Each seat's model and effort are set on the Seats tab">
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

const STARTS = ['runsAtOnce'] as const;
/**
 * What the owner's message here may start when starting runs from Discord is on (and a collaborator's,
 * with collaborator starts on too): every work type in
 * the routing registry, including ones added later. Channels separate concerns, not work types, so
 * there is nothing to pick. Runs at once is the one per-channel switch; 0 starts nothing.
 */
function StartsCard({ overview, channel, onSaved }: { overview: Overview; channel: ChannelView; onSaved: (c: ChannelView) => void }) {
  const d = useDraft(channel, STARTS, onSaved);
  const clamp = (v: string, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.floor(Number(v) || lo)));
  const state = overview.bot.startsOn ? 'Starting runs from Discord is on.' : 'Starting runs from Discord is off in the plugin settings, so nothing here starts yet.';
  const work = overview.registry.work;
  const listId = useId();
  return (
    <Card title="Starting runs" description={`${state} ${overview.bot.collaboratorStarts.on ? 'The owner\'s and collaborators\' own typed messages start runs, each as an ordinary BB thread on the sender\'s own machine.' : 'Only the owner\'s own typed message starts a run, as an ordinary BB thread on the owner\'s machine.'}`} dirty={d.dirty} saving={d.saving} onSave={d.save} onDiscard={d.discard}>
      <Problems problems={d.problems} />
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="flex min-w-0 flex-col gap-1 sm:col-span-2">
          <span id={listId} className="text-xs font-medium text-muted-foreground">Work types a message here can start</span>
          {work.length > 0 ? (
            <ul aria-labelledby={listId} className="flex flex-wrap gap-1.5">
              {work.map(w => <li key={w.key} translate="no" className="max-w-full break-words rounded-md border border-border px-2.5 py-1 font-mono text-xs">{w.key}</li>)}
            </ul>
          ) : (
            <p className="text-sm text-muted-foreground">{overview.registry.ok ? 'The routing registry lists no work types.' : 'The routing registry could not be read.'}</p>
          )}
          <span className="text-xs text-muted-foreground">Every channel starts every work type in the routing registry, including ones added later. Channels separate areas of work; the ceiling and caps still limit each run.</span>
        </div>
        <Field label="Runs going at once" hint={d.draft.runsAtOnce === 0 ? '0: this channel starts nothing' : 'A run counts while BB shows its thread working. 0 starts nothing here.'}>
          <TextInput type="number" min={0} max={20} className="tabular-nums" value={d.draft.runsAtOnce} onChange={e => d.set('runsAtOnce', clamp(e.target.value, 0, 20))} />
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
    <Card title="Keywords" description="A word in a message hints the work type to Jev. As a hashtag at the end of the message (#css) it picks the work outright." dirty={d.dirty} saving={d.saving} onSave={d.save} onDiscard={d.discard}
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
