/**
 * FV-37 (NM-3725): every refusal of work for a seat on a provider other than Claude Code and Codex
 * names that seat and its work type, in both reply styles. Review read 5 of PR #18 (NM-3681) found two
 * that did not: a typed effort the registry does not order (`effort:ultra #chore`), and an untagged
 * request whose route filter dropped the seat over a typed effort. Retargeted here to the four-bucket
 * registry of PR #22 (`general`, `complex-backend`). Claude Code and Codex replies stay main's.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createFakePluginHost } from '@get-bb/plugin-sdk/testing';
import { blankChannel, type Channel } from '../src/intake/channels.ts';
import { BASE_CRITERIA, type JevAnswers } from '../src/intake/jev.ts';
import { parseMessage } from '../src/intake/parse.ts';
import type { Person } from '../src/intake/people.ts';
import { parseRegistry, type Registry } from '../src/intake/registry.ts';
import { route, type Outcome } from '../src/intake/route.ts';
import { GOOGLE, googleInfo, googleModels } from './fakes/models.ts';
import { ceiling, hostSetup, PETER, peter, until, type Host } from './fakes/host.ts';

const FOUR_RAW = JSON.parse(readFileSync(new URL('./fixtures/registry-four.json', import.meta.url), 'utf8')) as Record<string, any>;
/** The four-bucket registry with the general seat on Google Neon, a provider BB added. */
const generalOnGoogle = () => {
  const raw = structuredClone(FOUR_RAW);
  raw.pools['google-neon'] = 'Google Neon usage';
  raw.seats.general = { provider: GOOGLE, model: 'gemini-neon-2', effort: 'ultra', pool: 'google-neon', subagents: false };
  return raw;
};
const ON_GOOGLE = parseRegistry(generalOnGoogle());
const FOUR = parseRegistry(FOUR_RAW);

const channelFor = (seats: string[]): Channel => ({
  ...blankChannel('factory', 'factory'), area: 'Factory views', projectId: 'proj_npi', allowedUserIds: [PETER],
  ceiling: { seats, permissionMode: 'accept-edits', pullRequest: 'draft' }, isDefault: false, updatedAt: 1,
});
const personFor = (reg: Registry): Person => ({
  discordUserId: PETER, name: 'Peter', hostId: 'host_peter', projectIds: ['proj_npi'], githubLogin: null, updatedAt: 1,
  ceiling: { seats: Object.keys(reg.seats), permissionMode: 'full', pullRequest: 'ready' },
});
const unsure: JevAnswers = {
  model: 'jev-1.14.0', inputTokens: 100, needsDecision: 0.1, production: 0.02,
  work: { type: 'choice', choice: 'ui', confidence: 0.4, probabilities: { ui: 0.4, general: 0.3, 'complex-backend': 0.2, 'long-horizon': 0.1 } },
  intent: { type: 'choice', choice: 'request', confidence: 0.95, probabilities: { request: 0.95, question: 0.03, chatter: 0.02 } },
};
function routeOf(reg: Registry, text: string, seats: string[] = Object.keys(reg.seats), jev: JevAnswers | null = null): Outcome {
  const channel = channelFor(seats);
  return route({
    registry: reg, channel, parsed: parseMessage(text, { workKeys: Object.keys(reg.work), keywords: [] }), author: PETER, owner: PETER, person: personFor(reg),
    usage: { userToday: 0, channelToday: 0 }, jev, rules: [], threshold: 0.7, questionWork: BASE_CRITERIA.questionWork,
    projects: [{ id: 'proj_npi', name: 'npi-manager' }],
  });
}
const NO_EFFORT = 'effort: names no effort level; the levels are low, medium, high, xhigh, max';
const REPRO = 'Fix the dated marketing test';

test('a typed effort the registry does not order names the seat and work type it was for, on a provider BB added (read 5 of PR #18, finding 2)', () => {
  assert.deepEqual(routeOf(ON_GOOGLE, `${REPRO} effort:ultra #general`), {
    kind: 'refused', why: [NO_EFFORT, 'it was for general work on general'], route: { work: 'general', seats: ['general'] },
  });
  // Antigravity is a provider BB added too: the four-bucket registry's own hard-backend seat.
  assert.deepEqual(routeOf(FOUR, `${REPRO} effort:ultra #complex-backend`), {
    kind: 'refused', why: [NO_EFFORT, 'it was for complex-backend work on hard-backend'], route: { work: 'complex-backend', seats: ['hard-backend'] },
  });
  // A seat typed with its work: the same.
  assert.deepEqual(routeOf(ON_GOOGLE, `${REPRO} effort:ultra seat:general`), {
    kind: 'refused', why: [NO_EFFORT, 'it was for general work on general'], route: { work: 'general', seats: ['general'] },
  });
  // Anything else wrong is refused as on main, with nothing to name.
  assert.deepEqual(routeOf(ON_GOOGLE, `${REPRO} effort:ultra work:nothing`), {
    kind: 'refused', why: [NO_EFFORT, 'work: names no work type in the registry (ui, complex-backend, long-horizon, general)'],
  });
  assert.equal((routeOf(ON_GOOGLE, `${REPRO} effort:ultra seat:nobody #general`) as { route?: unknown }).route, undefined);
});

test('an untagged request whose route filter drops a seat on a provider BB added over a typed effort names that seat and work type (read 5 of PR #18, finding 2)', () => {
  // No classifier, and a channel whose ceiling allows only the general seat.
  const none = routeOf(ON_GOOGLE, `${REPRO} effort:xhigh`, ['general']);
  assert.equal(none.kind, 'refused');
  assert.deepEqual((none as Extract<Outcome, { kind: 'refused' }>).route, { work: 'general', seats: ['general'] });
  assert.deepEqual(none.why, [
    'nothing read what the message means: no classifier is set up',
    'none of #factory\'s kinds of work fits its ceiling',
    'seat general runs at effort ultra for general work; effort xhigh is not one the Seats page saved for gemini-neon-2',
  ]);
  // The Antigravity seat of the four-bucket registry, alone in the ceiling.
  const neon = routeOf(FOUR, `${REPRO} effort:xhigh`, ['hard-backend']) as Extract<Outcome, { kind: 'refused' }>;
  assert.deepEqual(neon.route, { work: 'complex-backend', seats: ['hard-backend'] });
  assert.match(neon.why.at(-1)!, /^seat hard-backend runs at the model default for complex-backend work; effort xhigh is not one/);
  // An unsure classifier, where the general fallback is dropped over the effort and nothing else fits.
  const fallback = routeOf(ON_GOOGLE, `${REPRO} effort:xhigh`, ['general'], unsure) as Extract<Outcome, { kind: 'refused' }>;
  assert.equal(fallback.kind, 'refused');
  assert.deepEqual(fallback.route, { work: 'general', seats: ['general'] });
  assert.match(fallback.why.at(-1)!, /^seat general runs at effort ultra for general work/);
});

test('a ceiling refusal of a seat on a provider BB added names the route in the summary too', () => {
  const o = routeOf(ON_GOOGLE, `${REPRO} #general`, ['ui-author']);
  assert.deepEqual(o, { kind: 'refused', why: ['#factory cannot start general work; its ceiling allows ui-author'], route: { work: 'general', seats: ['general'] } });
});

test('the same refusals for Claude Code and Codex seats are main\'s, word for word', () => {
  // On the four-bucket registry, general is a Claude Code seat (main 78c2c70's outcomes).
  assert.deepEqual(routeOf(FOUR, `${REPRO} effort:ultra #general`), { kind: 'refused', why: [NO_EFFORT] });
  assert.deepEqual(routeOf(FOUR, `${REPRO} effort:ultra #ui`), { kind: 'refused', why: [NO_EFFORT] });
  assert.deepEqual(routeOf(FOUR, `${REPRO} #general`, ['ui-author']), { kind: 'refused', why: ['#factory cannot start general work; its ceiling allows ui-author'] });
  assert.deepEqual(routeOf(FOUR, `${REPRO} effort:ultra`), { kind: 'refused', why: [NO_EFFORT] });
  // Main's fixture has a floor: an effort below it, untagged, on a Codex-only ceiling.
  const old = parseRegistry(JSON.parse(readFileSync(new URL('./fixtures/registry.json', import.meta.url), 'utf8')));
  assert.deepEqual(routeOf(old, `${REPRO} effort:low`, ['chores-reviews']), {
    kind: 'refused', why: ['nothing read what the message means: no classifier is set up', 'none of #factory\'s kinds of work fits its ceiling'],
  });
  assert.deepEqual(routeOf(old, `${REPRO} effort:ultra #chore`), { kind: 'refused', why: [NO_EFFORT] });
});

// Both reply styles, through the bot, with fake Discord and BB hosts.
const setup = hostSetup(createFakePluginHost as never);
const registryAt = (registry: Record<string, any>) => {
  const path = join(realpathSync(mkdtempSync(join(tmpdir(), 'discord-refusal-'))), 'registry.json');
  writeFileSync(path, JSON.stringify(registry, null, 2));
  return path;
};
const installGoogle = (t: Host) => {
  t.world.bb.providers.catalog[GOOGLE] = googleModels();
  t.world.bb.providers.infos[GOOGLE] = googleInfo();
  t.world.bb.providerStates.push([GOOGLE, 'Google Neon', 'neon auth login']);
  t.world.bb.logins.host_peter = { [GOOGLE]: 'ready' };
};

test('in both reply styles, with starting on and off, the read 5 repros name the general seat and its work type', async () => {
  const path = registryAt(generalOnGoogle());
  for (const [live, level] of [[true, 'summary'], [true, 'full'], [false, 'summary'], [false, 'full']] as const) {
    const t = await setup({ discordStarts: live, registryPath: path }, { level, keywords: [], ceiling: { seats: ['general'], permissionMode: 'accept-edits', pullRequest: 'ready' } }, { live: true });
    try {
      installGoogle(t);
      // The fakes' People record names main's seats, which this registry lacks, so it was not saved.
      const saved = await t.rpc<{ ok: boolean; problems?: string[] }>('people.save', { person: { ...peter, ceiling: { ...ceiling, seats: ['ui-author', 'hard-backend', 'general'] } }, expectedUpdatedAt: null });
      assert.equal(saved.ok, true, saved.problems?.join('; '));
      for (const content of [`${REPRO} effort:ultra #general`, `${REPRO} effort:xhigh`]) {
        const m = t.send({ content });
        await until(() => t.repliesIn(m).length === 1);
        const reply = t.repliesIn(m)[0]!;
        const at = `${content}: ${level}, live ${live}: ${reply}`;
        assert.equal(t.world.spawns.length, 0, at);
        assert.match(reply, /^\*\*No route\.\*\*/, at);
        if (level === 'summary') assert.match(reply, /^Route: general → general$/m, at);
        else assert.match(reply, /general work on general|seat general runs at effort ultra for general work/, at);
      }
    } finally { await t.stop(); }
  }
});

test('when a Codex option is dropped before a seat on a provider BB added, the refusal still names the added seat', () => {
  // Main's fixture, floor high, with chores-reviews on Google Neon; the ceiling allows it and the Codex hard-backend.
  const raw = JSON.parse(readFileSync(new URL('./fixtures/registry.json', import.meta.url), 'utf8'));
  raw.pools['google-neon'] = 'Google Neon usage';
  raw.seats['chores-reviews'] = { provider: GOOGLE, model: 'gemini-neon-2', effort: 'ultra', pool: 'google-neon', subagents: false };
  const o = routeOf(parseRegistry(raw), `${REPRO} effort:low`, ['hard-backend', 'chores-reviews']) as Extract<Outcome, { kind: 'refused' }>;
  assert.equal(o.kind, 'refused');
  assert.deepEqual(o.route, { work: 'review', seats: ['chores-reviews'] });
  assert.match(o.why.at(-1)!, /^seat chores-reviews runs at effort ultra for review work; effort low is not one/);
});
