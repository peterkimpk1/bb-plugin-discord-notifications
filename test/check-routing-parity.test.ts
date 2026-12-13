/**
 * FV-36 (NM-3720): `test/fixtures/check_routing.py`, the Python parity copy of the routing check,
 * refuses what the TypeScript reader refuses. It accepts an effort name the registry does not order
 * where the TypeScript does (any provider other than Claude Code and Codex, and any provider when
 * the registry sets no floor), a version-2 registry with no `effortFloor`, and a seat at its model
 * default (`effortMode`). An ordered name is checked against the floor exactly as before.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkDispatch, parseRegistry, RegistryError } from '../src/intake/registry.ts';

const checker = new URL('./fixtures/check_routing.py', import.meta.url).pathname;
const read = (name: string) => JSON.parse(readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8')) as Record<string, any>;
const hasPython = () => { try { execFileSync('python3', ['--version']); return true; } catch { return false; } };
const dir = mkdtempSync(join(tmpdir(), 'check-routing-'));
let n = 0;
const fileOf = (raw: Record<string, any>) => { const path = join(dir, `registry-${++n}.json`); writeFileSync(path, JSON.stringify(raw)); return path; };

/** What check_routing.py prints as refused, one line each; empty when it prints ok. */
function python(path: string, args: string[] = []): string[] {
  try {
    assert.equal(execFileSync('python3', [checker, path, ...args], { encoding: 'utf8' }).trim(), 'ok');
    return [];
  } catch (error) {
    if (error instanceof assert.AssertionError) throw error;
    return String((error as { stdout: string }).stdout).trim().split('\n').map(l => l.replace(/^REFUSED: /, ''));
  }
}
/** What the TypeScript reader refuses in the registry itself. */
function typescript(raw: Record<string, any>): string[] {
  try { parseRegistry(raw); return []; } catch (e) {
    assert.ok(e instanceof RegistryError);
    return e.message.replace(/^Registry refused: /, '').split('; ');
  }
}
const clone = <T>(v: T): T => structuredClone(v);
const OLD = read('registry.json');
const FOUR = read('registry-four.json');
const LIVE = read('registry-live-20261210.json');
const withSeat = (base: Record<string, any>, name: string, seat: Record<string, unknown>) => {
  const raw = clone(base);
  raw.pools['google-neon'] = 'Google Neon usage';
  raw.seats[name] = { ...raw.seats[name], ...seat };
  return raw;
};
const NEON = { provider: 'google-neon', model: 'gemini-neon-2', pool: 'google-neon' };

const REGISTRIES: [string, Record<string, any>, string[]][] = [
  ['main\'s fixture', OLD, []],
  ['the four-bucket registry: version 2, no effortFloor, model-default seats', FOUR, []],
  ['today\'s live registry: model-default seats under a high floor', LIVE, []],
  ['an unordered effort on a provider BB added, under a floor', withSeat(OLD, 'chores-reviews', { ...NEON, effort: 'ultra' }), []],
  ['an unordered effort on any provider with no floor', withSeat(FOUR, 'general', { effort: 'ultracode' }), []],
  ['an unordered per-work effort for work on a provider BB added', { ...withSeat(OLD, 'chores-reviews', { ...NEON, effort: 'ultra' }), effortByWork: { chore: 'ultra' } }, []],
  ['an unordered effort on Codex under a floor', withSeat(OLD, 'chores-reviews', { effort: 'ultra' }), ['seat chores-reviews: effort ultra is below high']],
  ['an ordered effort below the floor on a provider BB added', withSeat(OLD, 'chores-reviews', { ...NEON, effort: 'medium' }), ['seat chores-reviews: effort medium is below high']],
  ['an ordered subagent effort below the floor', withSeat(OLD, 'lead', { subagents: { model: 'claude-opus-5-5', effort: 'low' } }), ['seat lead: subagent effort low is below high']],
  ['a floor the registry does not order', { ...clone(OLD), effortFloor: 'extreme' }, ['effort floor extreme is not in effortOrder']],
  ['a per-work floor the registry does not order', { ...clone(FOUR), effortFloorByWork: { ui: 'extreme' } }, ['effort floor extreme is not in effortOrder']],
  ['a per-work effort below its work\'s floor', { ...clone(FOUR), effortFloorByWork: { ui: 'xhigh' }, effortByWork: { ui: 'high' } }, ['effortByWork ui: effort high is below xhigh']],
  ['a per-work floor for work that does not exist', { ...clone(FOUR), effortFloorByWork: { gardening: 'high' } }, ['effortFloorByWork gardening: work does not exist']],
  ['the model default on Claude Code', withSeat(FOUR, 'general', { effortMode: 'model-default' }), ['seat general: effortMode model-default is only for a provider other than Claude Code and Codex']],
];

test('check_routing.py and the TypeScript reader accept and refuse the same registries', { skip: !hasPython() }, () => {
  for (const [label, raw, expected] of REGISTRIES) {
    assert.deepEqual(typescript(raw), expected, `TypeScript: ${label}`);
    assert.deepEqual(python(fileOf(raw)), expected, `Python: ${label}`);
  }
});

test('check_routing.py and the TypeScript dispatch check refuse the same dispatches on the four-bucket registry and with a seat on a provider BB added', { skip: !hasPython() }, () => {
  const neon = withSeat(OLD, 'chores-reviews', { ...NEON, effort: 'ultra' });
  const cases: [Record<string, any>, string, string, string, string][] = [
    [FOUR, 'general', 'general', 'claude-opus-5-5', 'low'],
    [FOUR, 'general', 'general', 'claude-opus-5-5', 'ultracode'],
    [FOUR, 'ui-author', 'ui', 'claude-opus-5-5', 'max'],
    [FOUR, 'hard-backend', 'complex-backend', 'gemini-4-neon-high', 'medium'],
    [FOUR, 'hard-backend', 'ui', 'claude-opus-5-5', 'high'],
    [{ ...clone(FOUR), effortFloorByWork: { ui: 'xhigh' } }, 'ui-author', 'ui', 'claude-opus-5-5', 'high'],
    [LIVE, 'hard-backend', 'complex-backend', 'gemini-4-neon-high', 'high'],
    [neon, 'chores-reviews', 'chore', 'gemini-neon-2', 'ultra'],
    [neon, 'chores-reviews', 'chore', 'gemini-neon-2', 'xhigh'],
    [neon, 'chores-reviews', 'chore', 'gemini-neon-2', 'low'],
    [OLD, 'chores-reviews', 'chore', 'gpt-6.2-sol', 'ultra'],
    [OLD, 'chores-reviews', 'chore', 'gpt-6.2-sol', 'medium'],
  ];
  for (const [raw, seat, work, model, effort] of cases) {
    const at = `${raw.version} ${seat} ${work} ${model} ${effort}`;
    assert.deepEqual(python(fileOf(raw), ['--seat', seat, '--work', work, '--model', model, '--effort', effort]), checkDispatch(parseRegistry(raw), seat, work, model, effort), at);
  }
});
