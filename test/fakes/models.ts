/**
 * BB's `providers` area as a fake: the installed providers (`list`) and what `models` answers for
 * each, in the SDK's shape. A test replaces an entry to make BB fail, or to answer as BB does for a
 * provider it no longer has: with the first available provider's models (`fallbackTo`).
 */
import type { BbPluginApi } from '@get-bb/plugin-sdk';

const efforts = (...list: string[]) => list.map(reasoningEffort => ({ reasoningEffort, description: `${reasoningEffort} effort` }));
const model = (id: string, displayName: string, supported: string[]) => ({
  id, model: id, displayName, description: displayName, isDefault: false, defaultReasoningEffort: 'high', supportedReasoningEfforts: efforts(...supported),
});
type FakeModel = ReturnType<typeof model> & { routeProviderId?: string };
const CLAUDE = ['low', 'medium', 'high', 'xhigh', 'ultracode', 'max'];
const CODEX = ['low', 'medium', 'high', 'xhigh'];

export type FakeEntry = FakeModel[] | Error | { fallbackTo: string };
export const fakeCatalog = (): Record<string, FakeEntry> => ({
  'claude-code': [
    model('claude-opus-5-5', 'Opus 5.5', CLAUDE),
    model('claude-fable-5-2', 'Fable 5.2', CLAUDE),
    model('claude-sonnet-5-5', 'Sonnet 5.5', CLAUDE),
    model('claude-haiku-5-5', 'Haiku 5.5', ['low', 'medium', 'high']),
  ],
  codex: [
    model('gpt-6.2-astra', 'GPT-6.2 Astra', CODEX),
    model('gpt-6.2-sol', 'GPT-6.2 Sol', CODEX),
  ],
});

export type FakeInfo = { displayName: string; serviceTiers?: { id: string; label: string }[] };
/** BB's installed providers: Codex reports service tiers, Claude Code none. */
export const fakeInfos = (): Record<string, FakeInfo> => ({
  'claude-code': { displayName: 'Claude Code' },
  codex: { displayName: 'Codex', serviceTiers: [{ id: 'default', label: 'Default' }, { id: 'fast', label: 'Fast' }] },
});

/**
 * A provider BB may add later (NM-3681), installed only where a test adds it: no service tiers, and
 * models whose effort names the registry's order partly or wholly leaves out.
 */
export const GOOGLE = 'google-neon';
export const googleInfo = (): FakeInfo => ({ displayName: 'Google Neon' });
export const googleModels = () => [
  model('gemini-neon-2', 'Gemini Neon 2', ['none', 'ultra']),
  model('gemini-neon-2-lite', 'Gemini Neon 2 Lite', ['low', 'medium', 'high']),
  model('gemini-neon-2-mix', 'Gemini Neon 2 Mix', ['medium', 'ultra']),
];
/** The fake catalog and providers with Google Neon added. */
export const withGoogle = () => ({ catalog: { ...fakeCatalog(), [GOOGLE]: googleModels() }, infos: { ...fakeInfos(), [GOOGLE]: googleInfo() } });

/**
 * The SDK's `providers` area over a catalog; `reads` records each provider whose models were asked
 * for. `infos` are BB's installed providers; a test may add one to it, and to `catalog`, at any time.
 */
export function fakeProviders(catalog: Record<string, FakeEntry> = fakeCatalog(), reads: string[] = [], infos: Record<string, FakeInfo> = fakeInfos()) {
  const all = () => Object.entries(infos).map(([id, info]) => ({ id, available: true, ...info }));
  // A provider answered with another's models is one BB no longer has by the time it answers: its answer's list leaves it out.
  const answering = () => all().filter(p => !(catalog[p.id] && 'fallbackTo' in (catalog[p.id] as object)));
  const fake = {
    reads,
    catalog,
    infos,
    /** While set, each models answer waits for it. */
    gate: null as Promise<void> | null,
    /** Runs before each provider-list read, by its 1-based number: throwing fails that read, a promise holds it. */
    beforeList: (_n: number): void | Promise<void> => {},
    listCalls: 0,
    area: {
      list: async () => {
        await fake.beforeList(++fake.listCalls);
        return all();
      },
      models: async ({ providerId }: { providerId?: string } = {}) => {
        const asked = providerId ?? '';
        reads.push(asked);
        if (fake.gate) await fake.gate;
        let entry = catalog[asked];
        if (entry instanceof Error) throw entry;
        if (entry && 'fallbackTo' in entry) entry = catalog[entry.fallbackTo];
        return { models: (entry as FakeModel[] | undefined) ?? [], selectedOnlyModels: [], providers: answering(), permissionCeiling: 'full', modelLoadError: null };
      },
    } as unknown as Pick<BbPluginApi['sdk']['providers'], 'models' | 'list'>,
  };
  return fake;
}

/**
 * Google Antigravity as BB lists it on the mini (FV-42, NM-3756): Gemini 4 Neon with no effort
 * control and BB's default named `medium`. Installed only where a test adds it (`withAntigravity`).
 */
export const ANTIGRAVITY = 'acp-antigravity';
export const NEON = 'gemini-4-neon-high';
export const antigravityInfo = (): FakeInfo => ({ displayName: 'Antigravity' });
export const antigravityModels = () => [{ ...model(NEON, 'Gemini 4 Neon', []), defaultReasoningEffort: 'medium' }];
/** The fake catalog and providers with Antigravity added. */
export const withAntigravity = () => ({ catalog: { ...fakeCatalog(), [ANTIGRAVITY]: antigravityModels() }, infos: { ...fakeInfos(), [ANTIGRAVITY]: antigravityInfo() } });
