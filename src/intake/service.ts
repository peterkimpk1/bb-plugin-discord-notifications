import { realpathSync, statSync } from 'node:fs';
import type { BbPluginApi } from '@get-bb/plugin-sdk';
import { openDatabase } from '../db.ts';
import { validateWebhook } from '../notification.ts';
import type { ChannelView, ImageResult, ImageView, LearningView, SeatsView, TryResult, VersionView } from '../rpc.ts';
import type { Sealer } from '../egress.ts';
import {
  channelInputSchema, channelProblems, createChannelStore, DEFAULT_CHANNEL_ID, parseWebhookMap, PERMISSION_MODES, PULL_REQUEST_LIMITS,
  type Channel, type ChannelInput,
} from './channels.ts';
import { classify, createPredictor, formatClassification, historyChannel, type Classification, type IntakeContext, type RouteContext } from './classify.ts';
import { shellQuote } from './brief.ts';
import { createImageStore, type MessageImage } from './images.ts';
import { BASE_CRITERIA, createJevClient, ranked } from './jev.ts';
import { learn, type LearningMode } from './learn.ts';
import { createLedger, type Version } from './ledger.ts';
import { loadRegistry, readRegistryFile, RegistryError, type Registry } from './registry.ts';
import { catalogFrom, seatsView, writeSeats, type Catalog, type SeatChange, type SeatsToken } from './seats.ts';
import { effortShown } from './seat-rules.ts';
import { createPeopleStore, personInputSchema, type PersonInput } from './people.ts';
import { indexThreads, sdkSource, seedRows } from './seed.ts';
import { own } from '../own.ts';
import { bounded, Stopped } from '../lifecycle.ts';

export interface IntakeSettings {
  webhookUrl: string | undefined;
  typesafeApiKey: string | undefined;
  channelWebhooks: string | undefined;
  registryPath: string;
  routeThreshold: number;
  learningMode: LearningMode;
  learningMinDiscord: number;
  ownerDiscordUserId: string;
  /** Collaborators may start runs: `discordCollaboratorStarts`, with `discordStarts` on too (NM-3455). Unset is false. */
  collaboratorStarts?: boolean;
}

type Api = Pick<BbPluginApi, 'storage' | 'sdk' | 'log' | 'storage'>;

/** The promise, or a rejection as soon as the signal aborts, so a stopping plugin is not left waiting on it. */
function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

export function createIntake(bb: Api, settings: { current(): IntakeSettings; set(patch: { channelWebhooks?: string | null; webhookUrl?: string | null }): Promise<unknown> }, seal: Sealer) {
  const db = openDatabase(bb);
  const channels = createChannelStore(db);
  channels.ensureDefault();
  const ledger = createLedger(db, seal);
  const people = createPeopleStore(db);
  const images = createImageStore(db, seal);

  let cached: { path: string; mtime: number; value: Registry | RegistryError } | null = null;
  function registry(): Registry | RegistryError {
    const path = settings.current().registryPath;
    let mtime = -1;
    try { mtime = statSync(path).mtimeMs; } catch { /* reported by loadRegistry */ }
    if (cached && cached.path === path && cached.mtime === mtime) return cached.value;
    let value: Registry | RegistryError;
    try { value = loadRegistry(path); } catch (e) { value = e instanceof RegistryError ? e : new RegistryError(String(e)); }
    cached = { path, mtime, value };
    return value;
  }
  /**
   * The registry read from its file now, whatever was read before: a start decides on it, and a file
   * replaced without a new modification time is still another file.
   */
  function registryNow(): Registry | RegistryError {
    cached = null;
    return registry();
  }
  function requireRegistry(): Registry {
    const r = registry();
    if (r instanceof RegistryError) throw r;
    return r;
  }

  let projectCache: { at: number; list: { id: string; name: string }[] } | null = null;
  /**
   * The host's SDK calls take no signal. Each is bounded here, so a host that never answers costs a
   * caller ten seconds at most and a stopping service nothing: the wait ends with the stop signal.
   */
  const HOST_MS = 10_000;
  const stopping = (e: unknown) => e instanceof Stopped && e.reason === 'stopped';
  async function projects(signal?: AbortSignal) {
    if (projectCache && Date.now() - projectCache.at < 60_000) return projectCache.list;
    try {
      const result = await bounded(bb.sdk.projects.list(), signal, HOST_MS);
      projectCache = { at: Date.now(), list: result.map(p => ({ id: p.id, name: p.name })) };
    } catch (e) {
      if (stopping(e)) throw e;
      projectCache = { at: Date.now(), list: projectCache?.list ?? [] };
    }
    return projectCache.list;
  }

  /**
   * BB's projects read now, never from the list kept above: a start resolves a `project:` name
   * against it, and a name given to another project a moment ago names that one. Null when BB did not
   * answer. A list read here is also the one kept, so the next message is classified under it.
   */
  async function projectsNow(signal: AbortSignal): Promise<{ id: string; name: string }[] | null> {
    try {
      const result = await bounded(bb.sdk.projects.list(), signal, HOST_MS);
      projectCache = { at: Date.now(), list: result.map(p => ({ id: p.id, name: p.name })) };
      return projectCache.list;
    } catch (e) {
      if (stopping(e) || signal.aborted) throw e;
      return null;
    }
  }

  let hostCache: { at: number; list: { id: string; name: string; status: 'connected' | 'disconnected' }[] } | null = null;
  async function hosts(signal?: AbortSignal) {
    if (hostCache && Date.now() - hostCache.at < 30_000) return hostCache.list;
    try {
      const result = await bounded(bb.sdk.hosts.list(), signal, HOST_MS);
      hostCache = { at: Date.now(), list: result.map(h => ({ id: h.id, name: h.name, status: h.status })) };
    } catch (e) {
      if (stopping(e)) throw e;
      hostCache = { at: Date.now(), list: hostCache?.list ?? [] };
    }
    return hostCache.list;
  }

  async function context(signal?: AbortSignal): Promise<IntakeContext> {
    const s = settings.current();
    return {
      seal,
      registry: requireRegistry(), criteria: BASE_CRITERIA, ledger, threshold: s.routeThreshold, projects: await projects(signal),
      owner: s.ownerDiscordUserId || null, collaboratorStarts: s.collaboratorStarts === true, personOf: id => people.get(id), images: images.of,
      jev: s.typesafeApiKey ? createJevClient({ apiKey: s.typesafeApiKey, seal, cache: ledger.cache() }) : null,
    };
  }

  /**
   * What routing reads, as it is now: the registry from its file, the records and the settings.
   * `projects` is BB's project list as the caller just read it (`projectsNow`); nothing here comes
   * from a list kept earlier. It awaits nothing, so a caller can route and act in one turn
   * (`routeNow`). Null when the registry cannot be read.
   */
  function routeContext(projects: { id: string; name: string }[]): RouteContext | null {
    const reg = registryNow();
    if (reg instanceof RegistryError) return null;
    const s = settings.current();
    return {
      registry: reg, criteria: BASE_CRITERIA, ledger, threshold: s.routeThreshold, projects,
      owner: s.ownerDiscordUserId || null, collaboratorStarts: s.collaboratorStarts === true, personOf: id => people.get(id),
    };
  }

  /** What the Learning page shows of a past message's images: never the link, which is gone. */
  const imageView = (i: MessageImage): ImageView[] => i.state === 'pending' ? []
    : [{ position: i.position, name: i.name, state: i.state, file: i.state === 'stored' ? i.file : null, type: i.type, bytes: i.bytes, width: i.width, height: i.height }];
  /** Images of the past messages a page shows, by ledger message id; a message with none is left out. */
  function imagesFor(messageIds: readonly string[]): Record<string, ImageView[]> {
    return Object.fromEntries(messageIds.flatMap(id => {
      const shown = images.of(id).flatMap(imageView);
      return shown.length ? [[id, shown]] : [];
    }));
  }

  /** The Seats page: the registry file the path names now, with BB's providers, models and tiers now. */
  async function seats(signal?: AbortSignal): Promise<SeatsView> {
    const path = settings.current().registryPath;
    let read: (ReturnType<typeof readRegistryFile> & { real: string }) | RegistryError;
    try {
      let real: string;
      try { real = realpathSync(path); } catch { real = path; }
      read = { ...readRegistryFile(real), real };
    } catch (e) { read = e instanceof RegistryError ? e : new RegistryError(String(e)); }
    const catalog = read instanceof RegistryError ? {} : await catalogFrom(bb.sdk.providers, signal);
    return seatsView(path, read, catalog);
  }

  const webhookSet = (id: string) => {
    const s = settings.current();
    if (id === DEFAULT_CHANNEL_ID) return !!s.webhookUrl && validateWebhook(s.webhookUrl);
    return !!own(parseWebhookMap(s.channelWebhooks), id);
  };

  function view(c: Channel): ChannelView {
    const since = new Date(); since.setHours(0, 0, 0, 0);
    const rows = db.prepare('SELECT outcome, created_at FROM intake_messages WHERE channel=?').all(c.id) as { outcome: string; created_at: number }[];
    const kinds = rows.map(r => (JSON.parse(r.outcome) as { kind: string }).kind);
    const { isDefault, updatedAt, ...input } = c;
    return {
      ...input, isDefault, updatedAt, webhookSet: webhookSet(c.id),
      stats: { messages: rows.length, today: rows.filter(r => r.created_at >= since.getTime()).length, routed: kinds.filter(k => k === 'route').length, asked: kinds.filter(k => k === 'choose').length, refused: kinds.filter(k => k === 'refused').length },
    };
  }

  function versionView(v: Version, active: number): VersionView {
    return {
      id: v.id, parent: v.parent, createdAt: v.createdAt, kind: v.kind, status: v.status, summary: v.summary, replay: v.replay,
      stale: v.status === 'proposed' && v.parent !== active,
      rules: v.content.rules, examples: Object.entries(v.content.examples).flatMap(([work, list]) => list.map(e => ({ work, text: e.text }))),
    };
  }

  const channelFor = (id: string) => channels.get(id) ?? historyChannel(requireRegistry());
  const tryHeadline = (c: Classification): string => {
    const o = c.outcome;
    const seat = (s: { seat: string; model: string; effort: string | null }) => `${s.seat} · ${s.model} · ${effortShown(s.effort)}`;
    if (o.kind === 'route') return `${o.work} → ${o.seats.map(seat).join(' + ')}`;
    if (o.kind === 'choose') return `Asks the person to pick: ${o.options.map(x => x.work).join(' or ')}`;
    if (o.kind === 'ignore') return 'No route: Jev reads it as chatter';
    return 'Refused';
  };

  return {
    db, ledger, channels, people, images, registry, registryNow, requireRegistry, context, routeContext, projectsNow, hosts, seal,

    /** One stored copy for the Learning page, from the plugin's database. Never a request to Discord. */
    image(file: string): ImageResult {
      const copy = images.read(file);
      return copy ? { ok: true, type: copy.type, base64: Buffer.from(copy.data).toString('base64') } : { ok: false, problems: ['That image is no longer kept.'] };
    },

    async overview() {
      const r = registry();
      const s = settings.current();
      return {
        registry: r instanceof RegistryError
          ? { ok: false, error: r.message, path: s.registryPath, version: null, seats: [], work: [] }
          : {
            ok: true, error: null, path: s.registryPath, version: r.version,
            seats: Object.entries(r.seats).map(([name, x]) => ({ name, provider: x.provider, model: x.model, effort: x.effort })),
            work: Object.entries(r.work).map(([key, seats]) => ({ key, seats })),
          },
        jevConfigured: !!s.typesafeApiKey, threshold: s.routeThreshold,
        learning: { mode: s.learningMode, minDiscord: s.learningMinDiscord }, ownerSet: !!s.ownerDiscordUserId,
        projects: await projects(),
        options: { permissionModes: [...PERMISSION_MODES], pullRequest: [...PULL_REQUEST_LIMITS] },
        hosts: await hosts(),
      };
    },

    seats,

    /**
     * Switches seats' models and efforts in the routing file, checked against what BB lists now. The
     * next start reads the new file; a run already started keeps what it started with.
     */
    async saveSeats(token: SeatsToken, changes: SeatChange[], signal?: AbortSignal) {
      let catalog: Catalog;
      try { catalog = await catalogFrom(bb.sdk.providers, signal); }
      catch (e) {
        if (signal?.aborted) throw e;
        return { ok: false as const, stale: false, problems: ['BB did not list its providers, so no model can be checked. Try again.'] };
      }
      // The active path, read after the last await: the write below is synchronous, so nothing changes it in between.
      const result = writeSeats(settings.current().registryPath, { token, changes }, catalog);
      if (!result.ok) return { ok: false as const, stale: result.stale, problems: result.problems };
      // Committed. From here on nothing can fail the save, not even the plugin stopping: it answers with the token written.
      const saved = { ok: true as const, token: result.token };
      try {
        registryNow();
        bb.log.info(`routing registry seats changed (${changes.map(c => `${c.seat}: ${c.provider} ${c.model} ${effortShown(c.effort ?? null)} ${c.pool}`).join('; ')}); the file as it was is at ${result.backup}`);
        return { ...saved, view: await untilAborted(seats(signal), signal), refreshProblem: null };
      } catch {
        return { ...saved, view: null, refreshProblem: 'Saved, but the seats could not be read again. Reload the Seats tab.' };
      }
    },

    listChannels() { return { channels: channels.list().map(view) }; },

    /** How often a channel's Discord messages got the question instead of a route. */
    askedRate(channelId: string) {
      const rows = db.prepare("SELECT outcome FROM intake_messages WHERE channel=? AND source='discord'").all(channelId) as { outcome: string }[];
      const asked = rows.filter(r => (JSON.parse(r.outcome) as { kind: string }).kind === 'choose').length;
      return { messages: rows.length, asked, rate: rows.length ? Math.round((asked / rows.length) * 100) / 100 : null };
    },

    listPeople() {
      const owner = settings.current().ownerDiscordUserId;
      return { people: people.list().map(p => ({ ...p, isOwner: !!owner && p.discordUserId === owner })) };
    },

    async savePerson(input: PersonInput, expectedUpdatedAt: number | null) {
      const parsed = personInputSchema.safeParse(input);
      if (!parsed.success) return { ok: false as const, problems: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`) };
      const problems: string[] = [];
      const r = registry();
      if (!(r instanceof RegistryError)) {
        for (const seat of parsed.data.ceiling.seats) if (!own(r.seats, seat)) problems.push(`Seat ${seat} is not in the registry`);
      }
      const known = new Set((await projects()).map(p => p.id));
      for (const id of parsed.data.projectIds) if (known.size && !known.has(id)) problems.push(`Project ${id} is not a BB project`);
      if (parsed.data.hostId && !(await hosts()).some(h => h.id === parsed.data.hostId)) problems.push(`Machine ${parsed.data.hostId} is not a BB machine`);
      if (problems.length) return { ok: false as const, problems };
      try {
        const saved = people.save(parsed.data, { expectedUpdatedAt });
        const owner = settings.current().ownerDiscordUserId;
        return { ok: true as const, person: { ...saved, isOwner: !!owner && saved.discordUserId === owner } };
      } catch (e) {
        return { ok: false as const, problems: [e instanceof Error ? e.message : String(e)] };
      }
    },

    removePerson(id: string) {
      const removed = people.remove(id);
      return { ok: removed, problems: removed ? [] : [`No person with Discord id ${id}`] };
    },

    saveChannel(input: ChannelInput, expectedUpdatedAt: number | null) {
      const parsed = channelInputSchema.safeParse(input);
      if (!parsed.success) return { ok: false as const, problems: parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`) };
      const r = registry();
      const problems = channelProblems(parsed.data, r instanceof RegistryError ? null : { seats: Object.keys(r.seats), work: Object.keys(r.work) });
      const clash = channels.list().find(c => c.id !== parsed.data.id && parsed.data.discordChannelId && c.discordChannelId === parsed.data.discordChannelId);
      if (clash) problems.push(`Discord channel ${parsed.data.discordChannelId} already belongs to #${clash.name}`);
      const nameClash = channels.list().find(c => c.id !== parsed.data.id && c.name.toLowerCase() === parsed.data.name.toLowerCase());
      if (nameClash) problems.push(`Another channel is already called ${parsed.data.name}`);
      if (problems.length) return { ok: false as const, problems };
      try {
        return { ok: true as const, channel: view(channels.save(parsed.data, { expectedUpdatedAt })) };
      } catch (e) {
        return { ok: false as const, problems: [e instanceof Error ? e.message : String(e)] };
      }
    },

    async removeChannel(id: string) {
      try {
        const removed = channels.remove(id);
        const map = parseWebhookMap(settings.current().channelWebhooks);
        if (own(map, id)) { delete map[id]; await settings.set({ channelWebhooks: JSON.stringify(map) }); }
        return { ok: removed, problems: removed ? [] : [`No channel ${id}`] };
      } catch (e) { return { ok: false, problems: [e instanceof Error ? e.message : String(e)] }; }
    },

    async setWebhook(id: string, url: string | null) {
      if (!channels.get(id)) return { ok: false, webhookSet: false, problems: [`No channel ${id}`] };
      if (url !== null && !validateWebhook(url)) return { ok: false, webhookSet: webhookSet(id), problems: ['Enter an HTTPS Discord webhook URL'] };
      if (id === DEFAULT_CHANNEL_ID) await settings.set({ webhookUrl: url });
      else {
        const map = parseWebhookMap(settings.current().channelWebhooks);
        if (url === null) delete map[id]; else map[id] = url;
        await settings.set({ channelWebhooks: Object.keys(map).length ? JSON.stringify(map) : null });
      }
      return { ok: true, webhookSet: webhookSet(id), problems: [] };
    },

    /** A dry run from the Channels page. Nothing is recorded and nothing starts. */
    async tryMessage(id: string, text: string, user: string): Promise<TryResult> {
      const channel = channels.get(id);
      if (!channel) return { kind: 'refused', headline: 'Refused', why: [`No channel ${id}`], jev: [], commands: [] };
      const c = await classify(await context(), { text, channel, author: user || null, source: 'cli', record: false });
      return {
        kind: c.outcome.kind, headline: tryHeadline(c), why: c.outcome.why,
        jev: ranked(c.jev?.work).slice(0, 3).map(r => ({ work: r.option, p: r.p })),
        commands: c.plans.map(p => shellQuote(p.command)),
      };
    },

    async classifyCommand(text: string, channelName: string, user: string | null, json: boolean) {
      const channel = channelName === 'history' ? historyChannel(requireRegistry()) : channels.byName(channelName);
      if (!channel) throw new Error(`No channel named ${channelName}. Add it on the Channels page.`);
      const c = await classify(await context(), { text, channel, author: user, source: 'cli', record: false });
      return json ? JSON.stringify(c, null, 2) + '\n' : formatClassification(c, requireRegistry());
    },

    learningView(): LearningView {
      const s = settings.current();
      const active = ledger.activeVersion().id;
      const labelled = ledger.labelled();
      const blank = () => ({ total: 0, correct: 0, asked: 0 });
      const byWork = new Map<string, LearningView['byWork'][number]>();
      for (const m of labelled) {
        const row = byWork.get(m.label) ?? { work: m.label, discord: blank(), seed: blank() };
        const b = m.source === 'discord' ? row.discord : row.seed;
        b.total++;
        if (m.outcome.kind === 'route' && m.outcome.work === m.label) b.correct++;
        if (m.outcome.kind === 'choose') b.asked++;
        byWork.set(m.label, row);
      }
      const counts = ledger.counts();
      const signals = ledger.signals(30);
      return {
        mode: s.learningMode, minDiscord: s.learningMinDiscord, threshold: s.routeThreshold,
        counts: { ...counts, discordLabelled: labelled.filter(m => m.source === 'discord').length, seedLabelled: labelled.filter(m => m.source !== 'discord').length },
        activeId: active,
        versions: ledger.versions().map(v => versionView(v, active)),
        signals: signals.map(x => ({ id: x.id, messageId: x.message_id, kind: x.kind, at: x.at, text: x.text.slice(0, 200), fromWork: x.from_work, toWork: x.to_work, fromSeat: x.from_seat, toSeat: x.to_seat, teaches: x.kind !== 'escalation' && !!x.to_work })),
        images: imagesFor([...new Set(signals.map(x => x.message_id))]),
        byWork: [...byWork.values()].sort((a, b) => b.discord.total + b.seed.total - a.discord.total - a.seed.total),
        lastRun: lastRun(),
      };
    },

    /** `signal` stops a pass mid-way: the plugin's lifecycle for the schedule, the caller's for a command. */
    async runLearning(now = Date.now(), signal?: AbortSignal) {
      const s = settings.current();
      if (s.learningMode === 'off') return { created: [], problems: ['Learning is off. Messages and corrections are still recorded.'] };
      const ctx = await context(signal);
      const runs = await learn(ledger, createPredictor(ctx, channelFor, signal), { threshold: s.routeThreshold, gate: { mode: s.learningMode, minDiscord: s.learningMinDiscord }, now });
      db.prepare("INSERT OR REPLACE INTO intake_kv(key,value) VALUES('lastRun',?)").run(JSON.stringify({ at: now, created: runs.length }));
      const active = ledger.activeVersion().id;
      return { created: runs.map(r => versionView(r.version, active)), problems: [] };
    },

    applyVersion(id: number) {
      try { const v = ledger.apply(id); return { ok: true as const, version: versionView(v, ledger.activeVersion().id) }; }
      catch (e) { return { ok: false as const, problems: [e instanceof Error ? e.message : String(e)] }; }
    },
    revertVersion(id: number) {
      try { const v = ledger.revertTo(id); return { ok: true as const, version: versionView(v, ledger.activeVersion().id) }; }
      catch (e) { return { ok: false as const, problems: [e instanceof Error ? e.message : String(e)] }; }
    },

    /** Bootstrap from history through the SDK. Incremental; `limit` bounds one call. */
    async seed(limit: number, signal?: AbortSignal) {
      const index = await indexThreads(db, sdkSource(bb.sdk), seal, { limit, concurrency: 4 });
      const ctx = await context(signal);
      const known = new Set((db.prepare("SELECT id FROM intake_messages WHERE source='seed'").all() as { id: string }[]).map(r => r.id));
      const rows = seedRows(db).filter(r => !known.has(`seed:${r.threadId}`)).slice(0, limit);
      const history = { ...historyChannel(ctx.registry), projectId: ctx.projects[0]?.id ?? 'proj_history' };
      for (const row of rows) {
        signal?.throwIfAborted();
        await classify(ctx, { text: row.text, channel: history, author: null, source: 'seed', id: `seed:${row.threadId}`, record: true, createdAt: row.createdAt, ran: { provider: row.provider, model: row.model, effort: row.effort }, threadId: row.threadId, title: row.title, signal });
      }
      return { ...index, classified: rows.length };
    },
  };

  function lastRun(): { at: number; created: number } | null {
    const row = db.prepare("SELECT value FROM intake_kv WHERE key='lastRun'").get() as { value: string } | undefined;
    return row ? JSON.parse(row.value) as { at: number; created: number } : null;
  }
}
export type Intake = ReturnType<typeof createIntake>;
