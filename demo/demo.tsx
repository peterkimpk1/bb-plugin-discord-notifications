import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import registryJson from '../test/fixtures/registry.json' with { type: 'json' };
import { shellQuote, spawnArgs } from '../src/intake/brief.ts';
import { requestTitle } from '../src/intake/title.ts';
import { RUN_PERMISSION_MODE, type Channel, type ChannelInput } from '../src/intake/channels.ts';
import type { JevAnswers } from '../src/intake/jev.ts';
import { parseMessage } from '../src/intake/parse.ts';
import { parseRegistry, shapeOf } from '../src/intake/registry.ts';
import { route, type Outcome } from '../src/intake/route.ts';
import type { PersonInput } from '../src/intake/people.ts';
import type { ChannelView, DirectoryView, LearningView, Overview, PersonView, SeatsView, TryResult, VersionView } from '../src/rpc.ts';
import { ApiContext, type Api } from '../src/ui/api.ts';
import { IntakePage } from '../src/ui/IntakePage.tsx';
import { ToastHost } from '../src/ui/kit.tsx';

/**
 * The real Channels and Learning pages on an in-memory backend with synthetic data. Routing runs
 * the plugin's own parser and router against the routing registry fixture; only Jev is simulated.
 */
const REG = parseRegistry(registryJson);
const OWNER = '100000000000000001';
const ANA = '200000000000000002';
const SAM = '300000000000000003';
const HOUR = 3_600_000;
const NOW = Date.now();

const projects = [
  { id: 'proj_shop', name: 'Storefront' },
  { id: 'proj_ops', name: 'Ops portal' },
  { id: 'proj_tools', name: 'Internal tools' },
];

const overview: Overview = {
  registry: {
    ok: true, error: null, path: '~/routing/registry.json', version: REG.version,
    seats: Object.entries(REG.seats).map(([name, s]) => ({ name, provider: s.provider, model: s.model, effort: s.effort })),
    work: Object.entries(REG.work).map(([key, seats]) => ({ key, seats })),
  },
  jevConfigured: true, threshold: 0.7, learning: { mode: 'propose', minDiscord: 100 }, ownerSet: true, projects,
  options: { permissionModes: ['accept-edits', 'auto', 'full'], pullRequest: ['none', 'draft', 'ready'] },
  hosts: [{ id: 'host_mini', name: 'Owner\'s Mac mini', status: 'connected' }, { id: 'host_ana', name: 'Ana\'s laptop', status: 'disconnected' }],
  bot: { state: 'ready', reason: null, user: 'factory-bot', paused: false, startsOn: false, threadSpawns: { on: false, active: false }, collaboratorStarts: { on: false, active: false }, channels: 2, today: { replied: 4, asked: 1 }, starts: {}, roles: { state: 'ok', checkedAt: NOW - 60_000, servers: [] } },
  outsideIntake: { total: 3, today: 1 },
};

let people: PersonView[] = [
  { discordUserId: OWNER, name: 'Owner', hostId: 'host_mini', projectIds: ['proj_shop', 'proj_ops', 'proj_tools'],
    ceiling: { seats: ['ui-author', 'hard-backend', 'chores-reviews', 'light', 'lead'], permissionMode: 'accept-edits', pullRequest: 'ready' }, githubLogin: 'owner-gh', updatedAt: NOW - 30 * HOUR, isOwner: true },
  { discordUserId: ANA, name: 'Ana', hostId: 'host_ana', projectIds: ['proj_shop'],
    ceiling: { seats: ['ui-author', 'light'], permissionMode: 'accept-edits', pullRequest: 'draft' }, githubLogin: null, updatedAt: NOW - 20 * HOUR, isOwner: false },
];

let channels: ChannelView[] = [
  {
    id: 'default', name: 'general', area: 'Notifications and small asks', projectId: 'proj_ops', otherProjectIds: [], discordChannelId: '400000000000000004',
    keywords: [], allowedUserIds: [OWNER], ceiling: { seats: ['chores-reviews', 'light'], permissionMode: 'accept-edits', pullRequest: 'draft' },
    perUserDailyCap: 3, channelDailyCap: 10, unknownSenders: 'silent', runsAtOnce: 1, trigger: 'mention', level: 'full', isDefault: true, updatedAt: NOW - 50 * HOUR, webhookSet: true,
    stats: { messages: 41, today: 2, routed: 29, asked: 8, refused: 4 },
  },
  {
    id: 'storefront', name: 'storefront', area: 'Shopify storefront, checkout and product pages', projectId: 'proj_shop', otherProjectIds: ['proj_ops'],
    discordChannelId: '500000000000000005',
    keywords: [{ word: 'css', work: 'ui-small' }, { word: 'copy', work: 'ui-small' }, { word: 'checkout', work: 'complex-backend' }],
    allowedUserIds: [OWNER, ANA, SAM], ceiling: { seats: ['ui-author', 'chores-reviews', 'light'], permissionMode: 'accept-edits', pullRequest: 'draft' },
    perUserDailyCap: 3, channelDailyCap: 10, unknownSenders: 'silent', runsAtOnce: 1, trigger: 'mention', level: 'full', isDefault: false,
    updatedAt: NOW - 20 * HOUR, webhookSet: true, stats: { messages: 188, today: 6, routed: 131, asked: 39, refused: 18 },
  },
  {
    id: 'backend', name: 'backend', area: 'Database, sync and costing', projectId: 'proj_ops', otherProjectIds: [], discordChannelId: '',
    keywords: [{ word: 'migration', work: 'complex-backend' }, { word: 'rls', work: 'complex-backend' }, { word: 'flaky', work: 'chore' }],
    allowedUserIds: [OWNER], ceiling: { seats: ['hard-backend', 'chores-reviews'], permissionMode: 'accept-edits', pullRequest: 'ready' },
    perUserDailyCap: 2, channelDailyCap: 6, unknownSenders: 'silent', runsAtOnce: 1, trigger: 'mention', level: 'full', isDefault: false, updatedAt: NOW - 3 * HOUR, webhookSet: false,
    stats: { messages: 83, today: 1, routed: 61, asked: 17, refused: 5 },
  },
];

/** A stand-in for Jev: word lists, softened into probabilities. Clearly worse than the real model. */
const CUES: Record<string, string[]> = {
  ui: ['page', 'screen', 'panel', 'table', 'redesign', 'layout', 'design', 'mockup', 'dashboard', 'drawer'],
  'ui-small': ['button', 'label', 'column', 'filter', 'copy', 'string', 'css', 'spacing', 'align', 'tooltip', 'icon'],
  'ui-revamp-pair': ['two takes', 'compare directions', 'two directions'],
  'long-horizon': ['epic build', 'this week', 'several slices', 'phases', 'over days'],
  'complex-backend': ['migration', 'rls', 'grant', 'ledger', 'costing', 'sync', 'concurrent', 'checkout', 'inventory', 'webhook'],
  review: ['review', 'qualify', 'pull request', 'audit', 'look over'],
  chore: ['test', 'rename', 'flaky', 'docs', 'clean up', 'cleanup', 'delete', 'refresh', 'bump', 'lint', 'dead code'],
  planning: ['plan', 'epic', 'roadmap', 'research', 'options', 'break down', 'spec'],
  triage: ['status', 'what happened', 'check in', 'where are we', 'is it done'],
};
function simulatedJev(text: string): JevAnswers {
  const t = text.toLowerCase();
  const score = Object.fromEntries(Object.entries(CUES).map(([w, cues]) => [w, cues.filter(c => t.includes(c)).length * 2.2]));
  const sum = Object.values(score).reduce((a, s) => a + Math.exp(s), 0);
  const probabilities = Object.fromEntries(Object.entries(score).map(([w, s]) => [w, Math.round((Math.exp(s) / sum) * 100) / 100]));
  const [choice, confidence] = Object.entries(probabilities).sort((a, b) => b[1] - a[1])[0]!;
  const chatter = /^(thanks|thank you|lol|nice|gm|ok|cool)\b/.test(t.trim()) ? 0.9 : 0.03;
  const question = chatter < 0.5 && /\?\s*$/.test(t.trim()) && !/^(can|could|would|please)\b/.test(t.trim()) ? 0.75 : 0.06;
  const request = Math.max(0, 1 - chatter - question);
  return {
    model: 'jev-1.14.0 (simulated)', inputTokens: 0,
    work: { type: 'choice', choice, confidence, probabilities },
    intent: { type: 'choice', choice: chatter > 0.5 ? 'chatter' : question > 0.5 ? 'question' : 'request', confidence: Math.max(chatter, question, request), probabilities: { request, question, chatter } },
    needsDecision: /\b(should we|which one|decide)\b/.test(t) ? 0.7 : 0.1,
    production: /\b(deploy|production|prod|merge it|release)\b/.test(t) ? 0.85 : 0.04,
  };
}

const daysAgo = (d: number) => NOW - d * 24 * HOUR;
const score = (total: number, correct: number) => ({ total, correct, wrong: Math.round((total - correct) * 0.4), asked: total - correct - Math.round((total - correct) * 0.4), byWork: {} });
const replay = (d: [number, number, number], s: [number, number, number], gate: 'discord' | 'seed-only', reason: string) => ({
  before: { discord: score(d[0], d[1]), seed: score(s[0], s[1]) }, after: { discord: score(d[0], d[2]), seed: score(s[0], s[2]) }, gate, reason,
});
let versions: VersionView[] = [
  { id: 0, parent: null, createdAt: daysAgo(21), kind: 'base', status: 'retired', summary: 'Base: work criteria only, no learned rules or examples', replay: null, stale: false, rules: [], examples: [] },
  {
    id: 1, parent: 0, createdAt: daysAgo(12), kind: 'rules', status: 'retired', summary: '+2 rules: "pre-push" → review, "flaky" → chore',
    replay: replay([22, 14, 16], [96, 71, 73], 'seed-only', 'no worse, but only 22 of 100 Discord messages are labelled; checked mostly on seeded briefs'),
    stale: false, rules: [{ phrase: 'pre-push', work: 'review', support: 9, precision: 1 }, { phrase: 'flaky', work: 'chore', support: 5, precision: 1 }], examples: [],
  },
  {
    id: 2, parent: 1, createdAt: daysAgo(6), kind: 'examples', status: 'active', summary: '+4 examples for ui-small, triage',
    replay: replay([31, 21, 23], [96, 73, 74], 'seed-only', 'no worse, but only 31 of 100 Discord messages are labelled; checked mostly on seeded briefs'),
    stale: false, rules: [{ phrase: 'pre-push', work: 'review', support: 9, precision: 1 }, { phrase: 'flaky', work: 'chore', support: 5, precision: 1 }],
    examples: [
      { work: 'ui-small', text: 'make the price column right aligned on the variants table' },
      { work: 'ui-small', text: 'swap the trash icon for the archive icon on saved carts' },
      { work: 'triage', text: 'did the nightly sync finish?' },
      { work: 'triage', text: 'where are we on the checkout fix' },
    ],
  },
  {
    id: 3, parent: 2, createdAt: daysAgo(3), kind: 'rules', status: 'rejected', summary: '+1 rule: "table" → ui',
    replay: replay([35, 25, 23], [96, 74, 74], 'seed-only', 'worse on Discord messages'),
    stale: false, rules: [{ phrase: 'table', work: 'ui', support: 4, precision: 0.92 }], examples: [],
  },
  {
    id: 4, parent: 2, createdAt: daysAgo(1), kind: 'examples', status: 'proposed', summary: '+3 examples for complex-backend',
    replay: replay([38, 27, 29], [96, 74, 76], 'seed-only', 'no worse, but only 38 of 100 Discord messages are labelled; checked mostly on seeded briefs'),
    stale: false, rules: [{ phrase: 'pre-push', work: 'review', support: 9, precision: 1 }, { phrase: 'flaky', work: 'chore', support: 5, precision: 1 }],
    examples: [
      { work: 'complex-backend', text: 'the ledger total drifts when two returns post at once' },
      { work: 'complex-backend', text: 'add the grant so the reporting role can read refunds' },
      { work: 'complex-backend', text: 'checkout double-charges when the webhook retries' },
    ],
  },
];
let activeId = 2;

/** A small made-up screenshot: the Learning page shows a past message's stored copy. */
const SCREENSHOT = 'iVBORw0KGgoAAAANSUhEUgAAAGAAAAA8CAIAAAAWtijjAAAAoUlEQVR42u3ZsQ1AQBSAYUOpDHC12iRGNIQBREShEg2lQqKg8dz38k/wFXfvckVZJd1UIAAECBAgQIB+CzSM8+P2DAYQIECAAAECdE7Tdl8OECBAgAABAmQPAgQIECBAgABdZl23iAECFAVompeIAQIE6CdADmlAgADZg7K/xfo6vQ8QoIhADmlAgADZg7zm4wL51QAECBAgQIAAAQKUA9ABKDVmr9+WcxsAAAAASUVORK5CYII=';

const learning = (): LearningView => ({
  mode: 'propose', minDiscord: 100, threshold: 0.7,
  counts: { messages: 408, labelled: 134, discordLabelled: 38, seedLabelled: 96, signals: 29 },
  activeId, versions: versions.map(v => ({ ...v, stale: v.status === 'proposed' && v.parent !== activeId })).reverse(),
  signals: [
    { id: 9, messageId: 'discord:1311000000000000009', kind: 'override', at: NOW - 2 * HOUR, text: 'the refund total on the order page is off by tax', fromWork: 'ui-small', toWork: 'complex-backend', fromSeat: null, toSeat: null, teaches: true },
    { id: 8, messageId: 'discord:1311000000000000008', kind: 'choice', at: NOW - 5 * HOUR, text: 'make the shipping banner less shouty', fromWork: null, toWork: 'ui-small', fromSeat: null, toSeat: null, teaches: true },
    { id: 7, messageId: 'discord:1311000000000000007', kind: 'escalation', at: NOW - 26 * HOUR, text: 'rebuild the bundle builder page', fromWork: null, toWork: null, fromSeat: 'light', toSeat: 'ui-author', teaches: false },
    { id: 6, messageId: 'discord:1311000000000000006', kind: 'reroute', at: NOW - 30 * HOUR, text: 'tidy up the old promo code paths', fromWork: 'planning', toWork: 'chore', fromSeat: null, toSeat: null, teaches: true },
    { id: 5, messageId: 'discord:1311000000000000005', kind: 'override', at: NOW - 50 * HOUR, text: 'check whether the nightly inventory sync ran', fromWork: 'complex-backend', toWork: 'triage', fromSeat: null, toSeat: null, teaches: true },
  ],
  images: {
    'discord:1311000000000000009': [
      { position: 0, name: 'order page.png', state: 'stored', file: '1311000000000000009-1.png', type: 'image/png', bytes: SCREENSHOT.length * 3 / 4, width: 96, height: 60 },
      { position: 1, name: 'screen recording.mov', state: 'skipped', file: null, type: null, bytes: null, width: null, height: null },
    ],
    'discord:1311000000000000006': [{ position: 0, name: 'promo codes.png', state: 'removed', file: null, type: 'image/png', bytes: 4_200_000, width: 2880, height: 1800 }],
  },
  byWork: [
    { work: 'ui-small', discord: { total: 11, correct: 8, asked: 2 }, seed: { total: 6, correct: 4, asked: 1 } },
    { work: 'complex-backend', discord: { total: 9, correct: 6, asked: 2 }, seed: { total: 14, correct: 10, asked: 2 } },
    { work: 'ui', discord: { total: 7, correct: 4, asked: 2 }, seed: { total: 12, correct: 5, asked: 4 } },
    { work: 'chore', discord: { total: 5, correct: 4, asked: 1 }, seed: { total: 19, correct: 16, asked: 1 } },
    { work: 'triage', discord: { total: 4, correct: 3, asked: 1 }, seed: { total: 3, correct: 0, asked: 2 } },
    { work: 'review', discord: { total: 2, correct: 2, asked: 0 }, seed: { total: 31, correct: 25, asked: 5 } },
    { work: 'planning', discord: { total: 0, correct: 0, asked: 0 }, seed: { total: 11, correct: 6, asked: 4 } },
  ],
  lastRun: { at: daysAgo(1), created: 1 },
});

const asChannel = (c: ChannelView): Channel => {
  const { webhookSet: _w, stats: _s, ...rest } = c;
  return rest;
};
function headline(o: Outcome): string {
  const seat = (s: { seat: string; model: string; effort: string | null }) => `${s.seat} · ${s.model} · ${s.effort ?? 'model default'}`;
  if (o.kind === 'route') return `${o.work} → ${o.seats.map(seat).join(' + ')}`;
  if (o.kind === 'choose') return `Asks the person to pick: ${o.options.map(x => x.work).join(' or ')}`;
  if (o.kind === 'ignore') return 'No route: Jev reads it as chatter';
  return 'Refused';
}

/**
 * `?directory=none`: the bot is online and in no server. `?directory=off`: there is no bot token.
 * `?directory=loading`: Discord listed a server and has not sent it yet. `?directory=empty`: the bot is
 * in a server with no text channel. `?key=off`: there is no TypeSafe key.
 */
const params = new URLSearchParams(location.search);
if (params.get('key') === 'off') overview.jevConfigured = false;
const NEEDED = ['View Channel', 'Read Message History', 'Create Public Threads', 'Send Messages in Threads', 'Add Reactions'];
const INVITE = 'https://discord.com/oauth2/authorize?client_id=100000000000000009&scope=bot&permissions=309237711936';
const ch = (id: string, name: string, missing: string[], category: string | null = 'Text channels', kind: 'text' | 'announcement' = 'text') => ({ id, name, label: name ? `#${name}` : `Hidden channel ${id}`, missing, kind, category });
const shown = params.get('directory');
const directory: DirectoryView = shown === 'none' ? { state: 'ready', user: 'factory-bot', inviteUrl: INVITE, guilds: [], waiting: 0, needed: NEEDED, senders: [] }
  : shown === 'off' ? { state: 'off', user: null, inviteUrl: null, guilds: [], waiting: 0, needed: NEEDED, senders: [] }
    : shown === 'loading' ? { state: 'ready', user: 'factory-bot', inviteUrl: INVITE, guilds: [], waiting: 1, needed: NEEDED, senders: [] }
      : shown === 'empty' ? { state: 'ready', user: 'factory-bot', inviteUrl: INVITE, guilds: [{ id: '900000000000000003', name: 'Voice only', channels: [] }], waiting: 0, needed: NEEDED, senders: [] }
        : {
          state: 'ready', user: 'factory-bot', inviteUrl: INVITE, needed: NEEDED, waiting: 0,
          // Who posts in #storefront: a collaborator in People, one who is not, and a collaborator's own bot.
          senders: [
            { channelId: '500000000000000005', id: '300000000000000003', name: 'Ana', bot: false, lastAt: Date.now() - 3_600_000 },
            { channelId: '500000000000000005', id: '300000000000000007', name: 'Jordan', bot: false, lastAt: Date.now() - 7_200_000 },
            { channelId: '500000000000000005', id: '300000000000000008', name: 'Jordan\'s Claudia', bot: true, lastAt: Date.now() - 7_100_000 },
          ],
          guilds: [
            { id: '900000000000000001', name: 'Acme Studio', channels: [
              ch('400000000000000004', 'general', []),
              ch('500000000000000005', 'storefront', [], 'Factory'),
              ch('600000000000000006', 'backend-private', NEEDED, 'Factory'),
              ch('700000000000000007', 'announcements', ['Create Public Threads', 'Send Messages in Threads', 'Add Reactions'], null, 'announcement'),
              ch('610000000000000061', '', NEEDED),
              ch('620000000000000062', '', NEEDED),
            ] },
            { id: '900000000000000002', name: 'Side projects', channels: [ch('800000000000000008', 'ideas', [])] },
          ],
        };

/** The Seats page's view of the fixture, with a synthetic model list per provider as BB would report it. */
const efforts = ['low', 'medium', 'high', 'xhigh', 'max'];
let seatsView: SeatsView = {
  ok: true, error: null, path: '~/.config/bb-factory/registry.json', token: { path: '/Users/demo/.config/bb-factory/registry.json', hash: 'demo-1' }, effortOrder: REG.effortOrder, effortFloor: REG.effortFloor ?? null,
  pools: Object.keys(REG.pools),
  seats: Object.entries(REG.seats).map(([name, s]) => ({
    name, provider: s.provider, model: s.model, effort: s.effort, pool: s.pool,
    subagents: s.subagents || null, fallbacks: [], floor: REG.effortFloor ?? null, work: Object.entries(REG.work).filter(([, x]) => x.includes(name)).map(([w]) => w),
    overrides: Object.entries(REG.work).filter(([w, x]) => x.includes(name) && REG.effortByWork?.[w] !== undefined)
      .map(([w]) => ({ work: w, effort: REG.effortByWork![w]!, floor: REG.effortFloor ?? null })),
    serviceTier: s.serviceTier ?? null,
  })),
  providers: [
    { id: 'claude-code', label: 'Claude Code', seatPool: 'claude', error: null, models: [
      { model: 'claude-opus-5-5', label: 'Opus 5.5', efforts }, { model: 'claude-fable-5-2', label: 'Fable 5.2', efforts },
      { model: 'claude-sonnet-5-5', label: 'Sonnet 5.5', efforts }, { model: 'claude-haiku-5-5', label: 'Haiku 5.5', efforts: ['low', 'medium', 'high'] },
    ], tiers: [] },
    { id: 'codex', label: 'Codex', seatPool: 'codex', error: null, models: [
      { model: 'gpt-6.2-astra', label: 'GPT-6.2 Astra', efforts: efforts.slice(0, 4) }, { model: 'gpt-6.2-sol', label: 'GPT-6.2 Sol', efforts: efforts.slice(0, 4) },
    ], tiers: ['default', 'fast'] },
  ],
};

const wait = (ms = 220) => new Promise(r => setTimeout(r, ms));
const validWebhook = (url: string) => /^https:\/\/(?:ptb\.|canary\.)?discord(?:app)?\.com\/api\/webhooks\/\d+\/[\w-]+$/.test(url);

/** Implements the plugin's RPC contract in memory. */
const api: Api = {
  async call(method: string, input?: unknown) {
    await wait();
    const i = input as Record<string, unknown>;
    switch (method) {
      case 'overview': return overview;
      case 'channels.list': return { channels };
      case 'discord.channels': return directory;
      case 'channels.save': {
        const c = i.channel as ChannelInput;
        const existing = channels.find(x => x.id === c.id);
        if (existing && i.expectedUpdatedAt !== existing.updatedAt) return { ok: false, problems: ['Someone saved this channel since you opened it. Reload to see their change.'] };
        if (!existing && i.expectedUpdatedAt !== null) return { ok: false, problems: [`No channel ${c.id}`] };
        if (!c.name.trim()) return { ok: false, problems: ['Give the channel a name'] };
        if (channels.some(x => x.id !== c.id && x.name === c.name)) return { ok: false, problems: [`A channel named ${c.name} exists`] };
        if (c.discordChannelId && !/^\d{17,20}$/.test(c.discordChannelId)) return { ok: false, problems: ['A Discord channel ID is 17 to 20 digits'] };
        if (c.keywords.some(k => !k.word.trim() || !REG.work[k.work])) return { ok: false, problems: ['Each keyword needs a word and a work type'] };
        const view: ChannelView = { ...c, isDefault: existing?.isDefault ?? false, updatedAt: Date.now(), webhookSet: existing?.webhookSet ?? false, stats: existing?.stats ?? { messages: 0, today: 0, routed: 0, asked: 0, refused: 0 } };
        channels = existing ? channels.map(x => (x.id === c.id ? view : x)) : [...channels, view];
        return { ok: true, channel: view };
      }
      case 'channels.remove': {
        const c = channels.find(x => x.id === i.id);
        if (!c) return { ok: false, problems: [`No channel ${String(i.id)}`] };
        if (c.isDefault) return { ok: false, problems: ['The default channel is the notifications webhook; it cannot be removed'] };
        channels = channels.filter(x => x.id !== i.id);
        return { ok: true, problems: [] };
      }
      case 'channels.setWebhook': {
        const c = channels.find(x => x.id === i.id);
        if (!c) return { ok: false, webhookSet: false, problems: [`No channel ${String(i.id)}`] };
        if (i.url !== null && !validWebhook(String(i.url))) return { ok: false, webhookSet: c.webhookSet, problems: ['Enter an HTTPS Discord webhook URL'] };
        channels = channels.map(x => (x.id === c.id ? { ...x, webhookSet: i.url !== null } : x));
        return { ok: true, webhookSet: i.url !== null, problems: [] };
      }
      case 'channels.try': {
        const view = channels.find(x => x.id === i.id)!;
        const channel = asChannel(view);
        const text = String(i.text);
        const parsed = parseMessage(text, { workKeys: Object.keys(REG.work), keywords: channel.keywords });
        const jev = parsed.problems.length ? null : simulatedJev(parsed.text);
        const author = String(i.user) || null;
        const o = route({
          registry: REG, channel, parsed, author, owner: OWNER, jev, rules: versions.find(v => v.id === activeId)!.rules,
          threshold: 0.7, questionWork: 'triage', projects, person: author ? people.find(p => p.discordUserId === author) ?? null : null,
        });
        const seats = o.kind === 'route' ? o.seats : o.kind === 'choose' ? o.options.map(x => x.seats[0]!) : [];
        const machine = o.kind === 'route' || o.kind === 'choose' ? o.machine : null;
        const projectId = o.kind === 'route' || o.kind === 'choose' ? o.projectId : '';
        const result: TryResult = {
          kind: o.kind, headline: headline(o), why: o.why,
          jev: jev?.work ? Object.entries(jev.work.probabilities).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([work, p]) => ({ work, p })) : [],
          commands: seats.map(s => shellQuote(spawnArgs(s, { projectId, permissionMode: RUN_PERMISSION_MODE, title: requestTitle({ text: parsed.text, channel: channel.name, task: parsed.spec.task ?? null }), machine }))),
        };
        if (o.kind === 'route' && shapeOf(REG, o.work, o.seats[0]!.seat) !== 'one-thread') result.why = [...result.why, `shape: ${shapeOf(REG, o.work, o.seats[0]!.seat)}`];
        return result;
      }
      case 'seats.get': return seatsView;
      case 'seats.save': {
        if ((i.token as { hash: string }).hash !== seatsView.token!.hash) return { ok: false, stale: true, problems: ['The routing registry changed since this page read it. Reload the seats and try again.'] };
        const changes = i.changes as { seat: string; provider: string; model: string; effort: string; pool: string }[];
        seatsView = {
          ...seatsView, token: { ...seatsView.token!, hash: `demo-${Date.now()}` },
          seats: seatsView.seats.map(s => {
            const c = changes.find(x => x.seat === s.name);
            return c ? { ...s, provider: c.provider, model: c.model, effort: c.effort, pool: c.pool } : s;
          }),
        };
        return { ok: true, token: seatsView.token, view: seatsView, refreshProblem: null };
      }
      case 'people.list': return { people };
      case 'people.save': {
        const p = i.person as PersonInput;
        const existing = people.find(x => x.discordUserId === p.discordUserId);
        if (existing && i.expectedUpdatedAt !== existing.updatedAt) return { ok: false, problems: ['Someone saved this person since you opened it. Reload to see their change.'] };
        if (!/^\d{17,20}$/.test(p.discordUserId)) return { ok: false, problems: ['A Discord user ID is 17 to 20 digits'] };
        const githubLogin = p.githubLogin === undefined ? existing?.githubLogin ?? null : p.githubLogin?.trim().toLowerCase() || null;
        const view: PersonView = { ...p, githubLogin, updatedAt: Date.now(), isOwner: p.discordUserId === OWNER };
        people = existing ? people.map(x => (x.discordUserId === p.discordUserId ? view : x)) : [...people, view];
        return { ok: true, person: view };
      }
      case 'people.remove': {
        people = people.filter(x => x.discordUserId !== i.id);
        return { ok: true, problems: [] };
      }
      case 'starts.collaborators': {
        const on = i.on === true;
        overview.bot = { ...overview.bot, collaboratorStarts: { on, active: on && overview.bot.startsOn } };
        return { on };
      }
      case 'learning.get': return learning();
      case 'learning.image': return i.file === '1311000000000000009-1.png' ? { ok: true, type: 'image/png', base64: SCREENSHOT } : { ok: false, problems: ['That image is no longer kept.'] };
      case 'learning.run': {
        await wait(900);
        const id = Math.max(...versions.map(v => v.id)) + 1;
        const v: VersionView = {
          id, parent: activeId, createdAt: Date.now(), kind: 'rules', status: 'proposed', summary: '+1 rule: "banner" → ui-small',
          replay: replay([38, 29, 30], [96, 76, 76], 'seed-only', 'no worse, but only 38 of 100 Discord messages are labelled; checked mostly on seeded briefs'),
          stale: false, rules: [...versions.find(x => x.id === activeId)!.rules, { phrase: 'banner', work: 'ui-small', support: 4, precision: 1 }], examples: versions.find(x => x.id === activeId)!.examples,
        };
        versions = [...versions, v];
        return { created: [v], problems: [] };
      }
      case 'learning.apply': {
        const v = versions.find(x => x.id === i.id);
        if (!v || v.status !== 'proposed') return { ok: false, problems: ['Only a proposed version can be applied'] };
        if (v.parent !== activeId) return { ok: false, problems: ['This proposal was replayed against an older version. Run learning again.'] };
        versions = versions.map(x => (x.id === activeId ? { ...x, status: 'retired' as const } : x.id === v.id ? { ...x, status: 'active' as const } : x));
        activeId = v.id;
        return { ok: true, version: versions.find(x => x.id === v.id)! };
      }
      case 'learning.revert': {
        const v = versions.find(x => x.id === i.id);
        if (!v || v.status !== 'retired') return { ok: false, problems: ['Only a retired version can be restored'] };
        const id = Math.max(...versions.map(x => x.id)) + 1;
        const copy: VersionView = { ...v, id, parent: activeId, createdAt: Date.now(), kind: 'revert', status: 'active', summary: `Back to version ${v.id}`, replay: null };
        versions = [...versions.map(x => (x.id === activeId ? { ...x, status: 'retired' as const } : x)), copy];
        activeId = id;
        return { ok: true, version: copy };
      }
    }
    throw new Error(`Unknown method ${method}`);
  },
} as Api;

function Demo() {
  const [subPath, setSubPath] = useState(() => decodeURIComponent(location.hash.slice(1)));
  useEffect(() => {
    const on = () => setSubPath(decodeURIComponent(location.hash.slice(1)));
    addEventListener('hashchange', on);
    return () => removeEventListener('hashchange', on);
  }, []);
  const navigate = (path: string, replace?: boolean) => {
    if (replace) history.replaceState(null, '', `#${path}`); else history.pushState(null, '', `#${path}`);
    setSubPath(path);
  };
  return (
    <ApiContext.Provider value={api}>
      <ToastHost>
        <IntakePage subPath={subPath} navigate={navigate} />
      </ToastHost>
    </ApiContext.Provider>
  );
}

createRoot(document.getElementById('root')!).render(<StrictMode><Demo /></StrictMode>);
