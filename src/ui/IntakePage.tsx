import { useState, type Dispatch, type SetStateAction } from 'react';
import type { ChannelView, Overview, PersonView } from '../rpc.ts';
import { useApi, useLoad } from './api.ts';
import { ChannelsPage } from './ChannelsPage.tsx';
import { CollaboratorStarts } from './CollaboratorStarts.tsx';
import { LearningPage } from './LearningPage.tsx';
import { PeoplePage } from './PeoplePage.tsx';
import { SeatsPage } from './SeatsPage.tsx';
import { SEATS_START, type SeatsState } from './seats.ts';
import { Badge, Button, Icon, Problems, cx, useToast } from './kit.tsx';

/** Routes inside the panel: "" or "channels/<id>", "channels/new", "people", "people/<id>", "people/new", "seats", "learning". */
export type IntakeRoute = { tab: 'channels' | 'people'; id: string | null; creating: boolean } | { tab: 'seats' } | { tab: 'learning' };
export function parseRoute(subPath: string): IntakeRoute {
  const [head, rest] = subPath.split('/').map(decodeURIComponent);
  if (head === 'learning') return { tab: 'learning' };
  if (head === 'seats') return { tab: 'seats' };
  if (head === 'people') return { tab: 'people', id: rest && rest !== 'new' ? rest : null, creating: rest === 'new' };
  if (head === 'channels' && rest === 'new') return { tab: 'channels', id: null, creating: true };
  return { tab: 'channels', id: head === 'channels' && rest ? rest : null, creating: false };
}

export function IntakePage({ subPath, navigate }: { subPath: string; navigate: (subPath: string, replace?: boolean) => void }) {
  const api = useApi();
  const toast = useToast();
  const route = parseRoute(subPath);
  const overview = useLoad(a => a.call('overview', null));
  const channels = useLoad(a => a.call('channels.list', null).then(r => r.channels));
  const learning = useLoad(a => a.call('learning.get', null));
  const people = useLoad(a => a.call('people.list', null).then(r => r.people));
  const [running, setRunning] = useState(false);
  const [learnProblems, setLearnProblems] = useState<string[]>([]);
  // The Seats tab's draft and save live here, above every error view and tab, so leaving the tab loses nothing.
  const seatsState = useState<SeatsState>(SEATS_START);

  const error = overview.error ?? channels.error ?? learning.error ?? people.error;
  if (error) {
    return (
      <Shell>
        <Problems problems={[`Could not load Discord intake: ${error}`]} />
        <Button onClick={() => { void overview.reload(); void channels.reload(); void learning.reload(); void people.reload(); }}>Try again</Button>
      </Shell>
    );
  }
  if (!overview.data || !channels.data || !learning.data || !people.data) return <Shell><Skeleton /></Shell>;
  const o = overview.data;
  const list = channels.data;
  const folks = people.data;
  const replacePerson = (p: PersonView) => people.set(folks.some(x => x.discordUserId === p.discordUserId) ? folks.map(x => (x.discordUserId === p.discordUserId ? p : x)) : [...folks, p]);

  const replace = (c: ChannelView) => channels.set(list.some(x => x.id === c.id) ? list.map(x => (x.id === c.id ? c : x)) : [...list, c]);
  const runLearning = async () => {
    setRunning(true);
    try {
      const r = await api.call('learning.run', null);
      setLearnProblems(r.problems);
      await learning.reload();
      if (!r.problems.length) toast(r.created.length ? `${r.created.length} change${r.created.length === 1 ? '' : 's'} replayed` : 'Nothing new to propose');
    } finally { setRunning(false); }
  };

  return (
    <Shell>
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <h1 className="text-lg font-semibold">Discord intake</h1>
          <StatusLine o={o} onChange={() => void overview.reload()} />
        </div>
        {route.tab === 'channels' && !route.creating && (
          <Button variant="primary" onClick={() => navigate('channels/new')}><Icon name="plus" className="size-3.5" />New channel</Button>
        )}
        {route.tab === 'people' && !route.creating && (
          <Button variant="primary" onClick={() => navigate('people/new')}><Icon name="plus" className="size-3.5" />Add person</Button>
        )}
      </header>

      <nav role="tablist" aria-label="Discord intake" className="flex gap-1 border-b border-border">
        <Tab current={route.tab === 'channels'} onClick={() => navigate('')}>Channels <span className="tabular-nums text-muted-foreground">{list.length}</span></Tab>
        <Tab current={route.tab === 'people'} onClick={() => navigate('people')}>People <span className="tabular-nums text-muted-foreground">{folks.length}</span></Tab>
        <Tab current={route.tab === 'seats'} onClick={() => navigate('seats')}>Seats <span className="tabular-nums text-muted-foreground">{o.registry.seats.length}</span></Tab>
        <Tab current={route.tab === 'learning'} onClick={() => navigate('learning')}>
          Learning {learning.data.versions.some(v => v.status === 'proposed' && !v.stale) && <span className="size-1.5 rounded-full bg-primary" aria-label="Proposals waiting" />}
        </Tab>
      </nav>

      {route.tab === 'channels' ? (
        <ChannelsPage
          overview={o}
          channels={list}
          selected={route.id}
          creating={route.creating}
          onSelect={id => navigate(`channels/${id}`)}
          onSaved={replace}
          onRemoved={id => { channels.set(list.filter(c => c.id !== id)); navigate('', true); }}
          onCreated={c => { replace(c); navigate(`channels/${c.id}`, true); }}
          onCancelCreate={() => navigate('', true)}
        />
      ) : route.tab === 'people' ? (
        <PeoplePage
          overview={o}
          people={folks}
          selected={route.id}
          creating={route.creating}
          onSelect={id => navigate(`people/${id}`)}
          onSaved={replacePerson}
          onRemoved={id => { people.set(folks.filter(p => p.discordUserId !== id)); navigate('people', true); }}
          onCreated={p => { replacePerson(p); navigate(`people/${p.discordUserId}`, true); }}
          onCancelCreate={() => navigate('people', true)}
        />
      ) : route.tab === 'seats' ? (
        <SeatsTab key={seatsState[0].loads} state={seatsState} onSaved={() => { void overview.reload(); }} />
      ) : (
        <LearningPage view={learning.data} onChange={learning.reload} running={running} onRun={runLearning} problems={learnProblems} />
      )}
    </Shell>
  );
}

/** Read only while the tab is open, and again after each committed save (its key is the save count). */
function SeatsTab({ state, onSaved }: { state: [SeatsState, Dispatch<SetStateAction<SeatsState>>]; onSaved: () => void }) {
  const seats = useLoad(a => a.call('seats.get', null));
  if (seats.error) return <><Problems problems={[`Could not load the seats: ${seats.error}`]} /><Button onClick={() => { void seats.reload(); }}>Try again</Button></>;
  if (!seats.data) return <div aria-busy="true" aria-label="Loading" className="h-64 animate-pulse rounded-lg bg-muted/60" />;
  return <SeatsPage view={seats.data} state={state} onSaved={onSaved} onReload={seats.reload} />;
}

function Shell({ children }: { children: React.ReactNode }) {
  return (
    <div className="h-full min-h-0 overflow-y-auto">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-5 text-foreground sm:px-6">{children}</div>
    </div>
  );
}

function Tab({ current, onClick, children }: { current: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" role="tab" aria-selected={current} onClick={onClick}
      className={cx('-mb-px flex h-9 items-center gap-1.5 border-b-2 px-3 text-sm', current ? 'border-primary font-medium text-foreground' : 'border-transparent text-muted-foreground hover:text-foreground')}>
      {children}
    </button>
  );
}

/** What can and cannot happen today, in one line. Problems turn into badges a reader can act on. */
function StatusLine({ o, onChange }: { o: Overview; onChange: () => void }) {
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <BotBadge bot={o.bot} onChange={onChange} />
      {o.bot.reason && <span>{o.bot.reason}</span>}
      {o.registry.ok
        ? <span className="tabular-nums">Routing registry v{o.registry.version} · {o.registry.seats.length} seats</span>
        : <Badge tone="bad"><Icon name="alert" className="size-3" />Routing registry: {o.registry.error ?? 'not set'}</Badge>}
      {!o.jevConfigured && (
        <>
          <Badge tone="warn">No TypeSafe key</Badge>
          <span>Hashtags, keywords and learned rules still route; a plain request gets the registry's kinds of work to pick from. The production and needs-a-decision readings are off. The text check for merge, deploy and production words still runs.</span>
        </>
      )}
      {!o.ownerSet && <Badge tone="warn">Owner's Discord ID not set</Badge>}
      {o.bot.state !== 'off' && <CollaboratorStarts bot={o.bot} onChange={onChange} />}
    </div>
  );
}

function BotBadge({ bot, onChange }: { bot: Overview['bot']; onChange: () => void }) {
  if (bot.state === 'off') return <><Badge tone="info">Bot off</Badge><span>Set the bot token in plugin settings to read Discord. Until then nothing is read.</span></>;
  if (bot.paused) return <><Badge tone="warn">Intake paused</Badge><span>The bot reads nothing and replies to nothing until you turn the pause off in plugin settings.</span></>;
  if (bot.state === 'stopped') return <Badge tone="bad"><Icon name="alert" className="size-3" />Bot stopped</Badge>;
  if (bot.state === 'waiting') return <Badge tone="warn">Bot waiting</Badge>;
  if (bot.state === 'stale') return <Badge tone="warn">Gateway proof of life expired</Badge>;
  if (bot.state !== 'ready') return <Badge tone="info">Bot {bot.state}</Badge>;
  return (
    <>
      <Badge tone="good">Bot online{bot.user ? ` as ${bot.user}` : ''}</Badge>
      <span>Reads {bot.channels} channel{bot.channels === 1 ? '' : 's'}. {bot.startsOn
        ? `${bot.collaboratorStarts.on ? 'The owner\'s and collaborators\' own messages can start runs; anyone else gets a dry run.' : 'The owner\'s own messages can start runs; everyone else gets a dry run.'} Today: ${bot.starts.confirmed ?? 0} started${bot.starts.unknown ? `, ${bot.starts.unknown} not confirmed` : ''}.`
        : 'Every reply is a dry run: the bot starts nothing.'}</span>
      <RolesNote roles={bot.roles} onChange={onChange} />
    </>
  );
}

/**
 * What keeping the work-type roles lacks: Manage Roles in a server, or anything it could not do. And
 * the roles it made for work types the registry no longer has: the plugin deletes no role, so they
 * stay until someone deletes them in Discord. A create whose outcome is unknown waits for Create
 * again; check the server's roles in Discord first, since a role of that name blocks a new one.
 */
function RolesNote({ roles, onChange }: { roles: Overview['bot']['roles']; onChange: () => void }) {
  const api = useApi();
  const toast = useToast();
  const [busy, setBusy] = useState<string | null>(null);
  const unconfirmed = roles.servers.flatMap(s => s.unconfirmed.map(u => ({ guildId: s.id, server: s.name, work: u.work, attempt: u.attempt })));
  const again = async (u: { guildId: string; server: string; work: string; attempt: number }) => {
    setBusy(`${u.guildId}:${u.work}`);
    try {
      const r = await api.call('roles.createAgain', { guildId: u.guildId, work: u.work, attempt: u.attempt });
      toast(r.cleared ? `The ${u.work} role in ${u.server} is made on the next pass` : `The ${u.work} role in ${u.server} changed since this page loaded; nothing was done`);
      onChange();
    } finally { setBusy(null); }
  };
  const orphaned = roles.servers.flatMap(s => s.orphaned.map(o => `${s.name}: ${o.work} (role ${o.roleId})`));
  if (roles.state !== 'problem' && !orphaned.length) return null;
  const lacking = roles.servers.filter(s => s.missing.length);
  const problems = roles.servers.flatMap(s => s.problems.map(p => `${s.name}: ${p}`));
  if (orphaned.length) problems.push(`Roles for work types the registry no longer has, left in place for you to delete in Discord if unused: ${orphaned.join(', ')}.`);
  return (
    <>
      <Badge tone="warn">{lacking.length ? 'Work-type roles need Manage Roles' : 'Work-type roles'}</Badge>
      <span className="break-words">
        {lacking.length ? `Give the bot Manage Roles in ${lacking.map(s => s.name).join(', ')} so @work mentions name the work. Typed #tags still work. ` : ''}
        {problems.join(' ')}
      </span>
      {unconfirmed.map(u => (
        <Button key={`${u.guildId}:${u.work}`} size="sm" disabled={busy !== null} onClick={() => void again(u)}>
          Create again: {u.work} in {u.server}
        </Button>
      ))}
    </>
  );
}

function Skeleton() {
  return (
    <div aria-busy="true" aria-label="Loading" className="space-y-4">
      <div className="h-6 w-48 animate-pulse rounded bg-muted" />
      <div className="h-9 w-full animate-pulse rounded bg-muted/60" />
      <div className="flex gap-4">
        <div className="hidden h-64 w-64 animate-pulse rounded-lg bg-muted/60 md:block" />
        <div className="h-64 flex-1 animate-pulse rounded-lg bg-muted/60" />
      </div>
    </div>
  );
}
