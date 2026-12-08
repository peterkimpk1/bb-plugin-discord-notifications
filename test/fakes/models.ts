/**
 * What BB answers to `providers.models` for each provider, in the SDK's shape: the models a provider
 * accepts and the reasoning efforts each takes. A test replaces an entry to make BB say less.
 */
import type { BbPluginApi } from '@get-bb/plugin-sdk';

const efforts = (...list: string[]) => list.map(reasoningEffort => ({ reasoningEffort, description: `${reasoningEffort} effort` }));
const model = (id: string, displayName: string, supported: string[]) => ({
  id, model: id, displayName, description: displayName, isDefault: false, defaultReasoningEffort: 'high', supportedReasoningEfforts: efforts(...supported),
});
const CLAUDE = ['low', 'medium', 'high', 'xhigh', 'ultracode', 'max'];
const CODEX = ['low', 'medium', 'high', 'xhigh'];

export const fakeCatalog = (): Record<string, ReturnType<typeof model>[] | Error> => ({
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

/** The SDK's `providers` area over a catalog; `reads` records each provider asked for. */
export function fakeProviders(catalog: Record<string, ReturnType<typeof model>[] | Error> = fakeCatalog(), reads: string[] = []) {
  return {
    reads,
    catalog,
    area: {
      list: async () => [],
      models: async ({ providerId }: { providerId?: string } = {}) => {
        reads.push(providerId ?? '');
        const entry = catalog[providerId ?? ''];
        if (entry instanceof Error) throw entry;
        return { models: entry ?? [], selectedOnlyModels: [], providers: [], permissionCeiling: 'full', modelLoadError: entry ? null : { code: 'provider_unavailable', providerId: providerId ?? '' } };
      },
    } as unknown as Pick<BbPluginApi['sdk']['providers'], 'models'>,
  };
}
