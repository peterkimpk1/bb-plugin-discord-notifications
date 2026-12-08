import { useState, type Dispatch, type SetStateAction } from 'react';
import type { ChannelView, Overview, PersonView } from '../rpc.ts';
import { useApi, useLoad } from './api.ts';
import { ChannelsPage } from './ChannelsPage.tsx';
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
          <StatusLine o={o} />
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
  return <div className="mx-auto flex w-full max-w-6xl flex-col gap-4 px-4 py-5 text-foreground sm:px-6">{children}</div>;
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
function StatusLine({ o }: { o: Overview }) {
  return (
    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
      <BotBadge bot={o.bot} />
      {o.registry.ok
        ? <span className="tabular-nums">Routing registry v{o.registry.version} · {o.registry.seats.length} seats</span>
        : <Badge tone="bad"><Icon name="alert" className="size-3" />Routing registry: {o.registry.error ?? 'not set'}</Badge>}
      {!o.jevConfigured && (
        <>
          <Badge tone="warn">No TypeSafe key</Badge>
          <span>Hashtags, keywords and learned rules still route; a plain request gets its channel's kinds of work to pick from. The production and needs-a-decision readings are off. The text check for merge, deploy and production words still runs.</span>
        </>
      )}
      {!o.ownerSet && <Badge tone="warn">Owner's Discord ID not set</Badge>}
    </div>
  );
}

function BotBadge({ bot }: { bot: Overview['bot'] }) {
  if (bot.state === 'off') return <><Badge tone="info">Bot off</Badge><span>Set the bot token in plugin settings to read Discord. Until then nothing is read.</span></>;
  if (bot.paused) return <><Badge tone="warn">Intake paused</Badge><span>The bot reads nothing and replies to nothing until you turn the pause off in plugin settings.</span></>;
  if (bot.state === 'stopped') return <Badge tone="bad"><Icon name="alert" className="size-3" />Bot stopped: {bot.reason}</Badge>;
  if (bot.state === 'waiting') return <Badge tone="warn">Bot waiting: {bot.reason}</Badge>;
  if (bot.state === 'connecting') return <Badge tone="info">Bot connecting</Badge>;
  return (
    <>
      <Badge tone="good">Bot online{bot.user ? ` as ${bot.user}` : ''}</Badge>
      <span>Reads {bot.channels} channel{bot.channels === 1 ? '' : 's'}. {bot.startsOn
        ? `The owner's own messages can start runs; everyone else gets a dry run. Today: ${bot.starts.confirmed ?? 0} started${bot.starts.unknown ? `, ${bot.starts.unknown} not confirmed` : ''}.`
        : 'Every reply is a dry run: the bot starts nothing.'}</span>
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
