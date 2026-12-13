/**
 * Spawning a child run from a run's Discord thread (FV-44, NM-3776). Off until `discordThreadSpawns`
 * is on, and only while starting runs from Discord is on too.
 *
 * The grammar: in the Discord thread of a run that is still going, the owner types
 *
 *     spawn <request> #<work> [model:<id>] [effort:<level>] [task:<key>] [project:<name>]
 *
 * `spawn` is the first word, after the mention a channel's trigger asks for. The rest is a request as
 * a channel message is: the owner's own words, then the tags, each read only at the end. No work tag
 * is needed (NM-3856): the request routes as a channel message does, a tag first, then a learned rule,
 * then the classifier. One that nothing routes to a single kind of work starts nothing, and is told
 * to add a tag. Any other message in the thread is steering's, exactly as before (`steer.ts`).
 *
 * With no override the child runs as its request routes, on the registry's seat, model and effort.
 * `model:` names a model BB lists now (`catalogFrom`) to run that seat's work on instead: not a
 * registry seat, as it does in a channel message. It is refused when BB lists no such model, when the
 * model is retired, when its provider is not signed in on the owner's machine or is at its usage
 * limit, and when it takes no effort this start can use. `effort:` is read as in a channel message:
 * a level of the registry's order at or above the work's floor, that the model takes.
 *
 * The child is an ordinary start (`starts.ts`): the same gate, caps, claim and reconciliation, keyed
 * by the command's own message. What differs is that its parent is the run the thread follows, that it
 * runs in that run's project unless a tag says otherwise, and that it gets a Discord thread of its own
 * in the parent's channel once BB confirmed it (`intake.ts`).
 */
import { routeWith, type RouteContext } from '../intake/classify.ts';
import type { Channel } from '../intake/channels.ts';
import { LAST_RESORT_PROVIDERS, PLAIN_ID, type Availability, type EffortRules, type RunTarget } from '../intake/fallback.ts';
import { startTier } from '../intake/brief.ts';
import { parseMessage, type Parsed } from '../intake/parse.ts';
import type { JevAnswers } from '../intake/jev.ts';
import type { Outcome } from '../intake/route.ts';
import { effortChoices, effortShown, type CatalogModel } from '../intake/seat-rules.ts';
import { own } from '../own.ts';

/** `spawn` as the first word, alone or before the request. */
const COMMAND = /^\s*spawn(?=\s|$)/i;

/** The request of a spawn command, after its first word; null when the text is not one. */
export function spawnBody(text: string): string | null {
  const m = COMMAND.exec(text);
  return m ? text.slice(m[0].length).trim() : null;
}

/** Providers and models no spawn runs on, whatever BB lists. */
const RETIRED_PROVIDERS: ReadonlySet<string> = new Set(['codex']);
const RETIRED_MODELS: readonly RegExp[] = [/codex/i, /^gpt-6(?:\.\d+)*-(?:sol|astra)(?![A-Za-z0-9])/i];
const retiredModel = (model: string) => RETIRED_MODELS.some(r => r.test(model));
const RETIRED = 'the model: tag names a retired model (Codex, and the gpt-6 sol and astra models); name a current one';

/**
 * The route of a spawn command's request, under the records as `ctx` has them now: read as a channel
 * message is, without its `model:` (the override is the gate's to apply, not a seat to pick), with the
 * classifier's answers when it was asked (`was`, an untagged command) and as a dry run. Nothing is
 * awaited and nothing is written, so the start gate can route it again in the turn it decides, with
 * the answers already given.
 */
export function spawnRoute(ctx: RouteContext, body: string, now: { channel: Channel; author: string; images: number; taskProject: string | null; roles?: Record<string, string> }, was: { jev: JevAnswers | null; jevError: string | null } = { jev: null, jevError: null }): { outcome: Outcome; parsed: Parsed } {
  const parsed = parseMessage(body, { workKeys: Object.keys(ctx.registry.work), keywords: now.channel.keywords, roles: now.roles ?? {} });
  const { model: _override, ...spec } = parsed.spec;
  const outcome = routeWith(ctx, {
    channel: now.channel, parsed: { ...parsed, spec: { ...spec, dry: true } }, author: now.author, jev: was.jev, jevError: was.jevError,
    replay: false, images: now.images, taskProject: now.taskProject, addressed: true,
  });
  return { outcome, parsed };
}

/**
 * What runs a spawn whose command named `model`, typed as the parser lowercased it: the first
 * provider BB lists it for, the seat's own provider first, then the last resort's order, then every
 * other provider BB has. `effort` is the route's effort for the seat; `typed` says the command named it.
 * Every refusal names the key and never the typed value; it may list what BB lists.
 */
export function overrideRun(model: string, seatProvider: string, effort: { routed: string | null; typed: boolean }, a: Availability, rules: EffortRules): { ok: true; run: RunTarget } | { ok: false; why: string } {
  if (retiredModel(model)) return { ok: false, why: RETIRED };
  const providers = [...new Set([seatProvider, ...LAST_RESORT_PROVIDERS, ...Object.keys(a.catalog)])];
  const listed = (provider: string): CatalogModel[] => {
    const entry = own(a.catalog, provider);
    return entry && 'models' in entry ? entry.models : [];
  };
  const named = (m: CatalogModel) => m.model.toLowerCase() === model;
  const provider = providers.find(p => !RETIRED_PROVIDERS.has(p) && listed(p).some(named));
  if (!provider) {
    if (providers.some(p => RETIRED_PROVIDERS.has(p) && listed(p).some(named))) return { ok: false, why: RETIRED };
    const current = providers.filter(p => !RETIRED_PROVIDERS.has(p)).flatMap(p => listed(p).map(m => m.model)).filter(m => PLAIN_ID.test(m) && !retiredModel(m));
    return { ok: false, why: `what the model: tag names is not a model BB lists${current.length ? `; BB lists ${[...new Set(current)].join(', ')}` : ''}` };
  }
  const m = listed(provider).find(named)!;
  if (!PLAIN_ID.test(provider) || !PLAIN_ID.test(m.model)) return { ok: false, why: 'the model: tag names a model whose id is not in the usual form' };
  if (a.logins.get(provider)?.status !== 'ready') return { ok: false, why: `${provider}, which runs that model, is not signed in on your machine` };
  if (a.overLimit.has(provider)) return { ok: false, why: `${provider}, which runs that model, is at its usage limit` };
  const choices = effortChoices(provider, rules.order, rules.floor, m);
  const at = (effort.typed ? [effort.routed] : [effort.routed, m.bbDefault ?? null, null]).find(e => choices.includes(e));
  if (at === undefined) {
    const takes = choices.map(effortShown).join(', ');
    return { ok: false, why: effort.typed ? `the effort: tag names an effort ${m.model} does not take for this work${takes ? `; it takes ${takes}` : ''}` : `${m.model} takes no effort this work can use` };
  }
  return { ok: true, run: { provider, model: m.model, effort: at, serviceTier: startTier({ provider }) } };
}
