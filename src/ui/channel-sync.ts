/**
 * The Channels page's list (NM-3860): the server's live text channels from the bot's own Discord
 * connection, each with the route (channel record) that reads it, if any. Plain data, so the page and
 * its tests read the same answer.
 *
 * - A Discord channel with no route is listed with intake off. One first seen since the last visit is `new`.
 * - A route whose Discord channel is now named differently is `renamed`: it keeps working, and the
 *   page offers to take Discord's name.
 * - A route whose Discord channel is gone from a server Discord has sent in full is `deleted`.
 * - A route linked to no Discord channel (the default notifications channel, or one never linked) is
 *   listed apart, as is one whose channel is in a server Discord has not sent yet.
 */
import type { ChannelInput } from '../intake/channels.ts';
import type { ChannelView, DirectoryView, Overview, PersonView } from '../rpc.ts';
import { current } from './picker.ts';

export type LiveChannel = DirectoryView['guilds'][number]['channels'][number] & { guild: string; guildId: string };

export interface ChannelRow {
  /** The Discord channel; null for a route linked to none. */
  live: LiveChannel | null;
  /** The route that reads it; null while intake is off for it. */
  route: ChannelView | null;
  /** First seen since the last visit. */
  fresh: boolean;
  /** The route's name, when Discord now names the channel differently. */
  renamedFrom: string | null;
}

export interface Group { title: string; rows: ChannelRow[] }

export interface Synced {
  /** Whether the list is Discord's as it is now: the bot is online and has sent every server. */
  live: boolean;
  groups: Group[];
  /** Routes whose Discord channel was deleted. */
  deleted: ChannelView[];
  /** Routes linked to no Discord channel, or to one not listed yet. */
  unlinked: ChannelView[];
  renamed: ChannelRow[];
  fresh: ChannelRow[];
}

/** Every text channel the bot can see now, in Discord's order. Empty unless the bot is online. */
export function liveChannels(d: DirectoryView | null): LiveChannel[] {
  if (!current(d)) return [];
  return d.guilds.flatMap(g => g.channels.map(c => ({ ...c, guild: g.name, guildId: g.id })));
}

/**
 * The page's list. `seen` holds the Discord channel ids listed on an earlier visit, or null on the
 * first: then nothing counts as new.
 */
export function syncChannels(d: DirectoryView | null, routes: ChannelView[], seen: ReadonlySet<string> | null): Synced {
  const channels = liveChannels(d);
  const complete = current(d) && d.waiting === 0;
  const byDiscord = new Map(routes.filter(r => r.discordChannelId).map(r => [r.discordChannelId, r]));
  const listed = new Set(channels.map(c => c.id));
  const servers = new Set(channels.map(c => c.guildId)).size;
  const groups: Group[] = [];
  for (const c of channels) {
    const route = byDiscord.get(c.id) ?? null;
    const title = servers > 1 ? `${c.guild} · ${c.category ?? 'No category'}` : c.category ?? 'No category';
    const row: ChannelRow = {
      live: c, route, fresh: !route && seen !== null && !seen.has(c.id),
      renamedFrom: route && c.name && route.name !== c.name ? route.name : null,
    };
    const group = groups.find(g => g.title === title);
    if (group) group.rows.push(row); else groups.push({ title, rows: [row] });
  }
  const away = routes.filter(r => !r.discordChannelId || !listed.has(r.discordChannelId));
  const deleted = complete ? away.filter(r => r.discordChannelId) : [];
  const rows = groups.flatMap(g => g.rows);
  return {
    live: complete, groups, deleted,
    unlinked: away.filter(r => !deleted.includes(r)),
    renamed: rows.filter(r => r.renamedFrom !== null),
    fresh: rows.filter(r => r.fresh),
  };
}

/** A route id from a Discord channel's name, not taken by another route. */
export function routeId(name: string, taken: ReadonlySet<string>): string {
  const base = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 36) || 'channel';
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/**
 * The route intake turns on with: the default channel's project (else the first BB project), every
 * seat, answered when mentioned, one run at once, a draft pull request at most, and the owner as the
 * one person it answers. Every work type is always allowed.
 */
export function defaultRoute(c: LiveChannel, routes: ChannelView[], overview: Overview, people: PersonView[]): ChannelInput {
  const fallback = routes.find(r => r.isDefault)?.projectId || overview.projects[0]?.id || '';
  const owner = people.find(p => p.isOwner)?.discordUserId;
  return {
    id: routeId(c.name || c.id, new Set(routes.map(r => r.id))), name: c.name || c.id, area: '', projectId: fallback, otherProjectIds: [],
    discordChannelId: c.id, keywords: [], allowedUserIds: owner ? [owner] : [],
    ceiling: { seats: overview.registry.seats.map(s => s.name), permissionMode: 'auto', pullRequest: 'draft' },
    perUserDailyCap: 3, channelDailyCap: 10, unknownSenders: 'silent', runsAtOnce: 1, trigger: 'mention', level: 'full',
  };
}

/** A route's one-line summary, as its row shows it. */
export function routeSummary(r: ChannelView, overview: Overview, people: PersonView[]): string {
  const project = overview.projects.find(p => p.id === r.projectId)?.name ?? 'No project';
  const names = r.allowedUserIds.map(id => people.find(p => p.discordUserId === id)?.name ?? 'someone');
  const who = names.length === 0 ? 'answers nobody' : names.length <= 2 ? names.join(' and ') : `${names.length} people`;
  const when = r.trigger === 'mention' ? 'when mentioned' : 'every message';
  const runs = r.runsAtOnce === 0 ? 'starts nothing' : `${r.runsAtOnce} at once`;
  return [project, who, when, runs, r.ceiling.pullRequest === 'none' ? 'no PR' : `${r.ceiling.pullRequest} PR`].join(' · ');
}

/** What is wrong with a route, worst first, each with how to fix it. */
export interface RouteProblem { tone: 'bad' | 'warn'; text: string; /** Save waits until it is fixed. */ blocks?: true }
export function routeProblems(r: ChannelInput, live: LiveChannel | null, overview: Overview, people: PersonView[], bot: string | null): RouteProblem[] {
  const out: RouteProblem[] = [];
  const who = bot ? `@${bot}` : 'The bot';
  if (live?.missing.includes('View Channel')) out.push({ tone: 'bad', text: `${who} cannot see this channel. In Discord: Edit Channel, Permissions, add ${who} and allow ${live.missing.join(', ')}.` });
  else if (live && live.missing.length) out.push({ tone: 'bad', text: `${who} is missing ${live.missing.join(', ')} here. In Discord: Edit Channel, Permissions, add ${who} and allow them.` });
  if (!r.projectId || !overview.projects.some(p => p.id === r.projectId)) out.push({ tone: 'bad', text: 'Pick a BB project.', blocks: true });
  if (r.ceiling.seats.length === 0) out.push({ tone: 'bad', text: 'Pick at least one seat under More options.', blocks: true });
  if (r.allowedUserIds.length === 0) out.push({ tone: 'warn', text: 'Nobody is picked, so the bot answers nobody here.' });
  for (const id of r.allowedUserIds) {
    const p = people.find(x => x.discordUserId === id);
    if (!p) out.push({ tone: 'warn', text: `Discord user ${id} has no People record, so they get ${r.unknownSenders === 'dry-run' ? 'dry runs' : 'no answer'}.` });
    else if (!p.hostId) out.push({ tone: 'warn', text: `${p.name} has no machine in People, so their messages start nothing.` });
    else if (!overview.hosts.some(h => h.id === p.hostId && h.status === 'connected')) out.push({ tone: 'warn', text: `${p.name}'s machine is offline, so their messages start nothing until it is back.` });
  }
  return out;
}
