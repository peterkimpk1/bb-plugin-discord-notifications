/**
 * The one way out. Every piece of text that came from a Discord message, an agent or a BB thread
 * passes through `Sealer` before it leaves for Discord or the classifier, or is written to the
 * plugin's own storage. The sealer removes the plugin's configured secret values and known
 * credential shapes, turns home paths into `~`, and turns links that only BB or this machine can
 * open into labels. It reads literal text and text hidden behind `%XX` escapes or HTML entities.
 *
 * It is hard to bypass on purpose. The transports, the classifier client and the stores accept only
 * `Sealed<T>` or `SafeText`. A `Sealed<T>` cannot be written as an object literal (it has a private
 * field) and its class is not exported, so the only way to get one is a `Sealer`. Each exit also
 * checks at run time with `open`, which throws for anything else.
 *
 * Settings an owner types on the plugin's own pages (a channel's name, a registry path) are not
 * message text and do not pass through here.
 */
import { redactAll, scrub } from './discord/safety.ts';

declare const SAFE: unique symbol;
/** A string the sealer cleaned. */
export type SafeText = string & { readonly [SAFE]: true };

class Seal<T> {
  readonly #sealed = true;
  readonly value: T;
  /** Strings kept exactly as given: see `Sealer.data`. */
  readonly keep: readonly string[];
  constructor(value: T, keep: readonly string[]) {
    this.value = value;
    this.keep = keep;
  }
  static is(candidate: unknown): candidate is Seal<unknown> {
    return typeof candidate === 'object' && candidate !== null && #sealed in candidate && candidate.#sealed;
  }
}
/** A value whose every string the sealer cleaned. Only a `Sealer` makes one. */
export type Sealed<T> = Seal<T>;

export const isSealed = (candidate: unknown): candidate is Sealed<unknown> => Seal.is(candidate);

/** The value inside a seal. Throws for anything a `Sealer` did not make, so an exit fails closed. */
export function open<T>(sealed: Sealed<T>): T {
  if (!Seal.is(sealed)) throw new Error('Unsealed text reached an exit; everything that leaves goes through the sealer in src/egress.ts');
  return sealed.value;
}

export interface EgressConfig {
  /** The plugin's own secret values, longest first. */
  secrets: readonly string[];
  /** Host names that need BB to open. */
  bbHosts: readonly string[];
}

export interface Sealer {
  /** The one function: secrets, credentials, home paths and the link rule. */
  text(text: string): SafeText;
  /**
   * Secrets, credentials and home paths only. For Markdown about to be parsed, whose links the
   * formatter turns into labels itself; what it renders still goes through `text`.
   */
  redact(text: string): string;
  /**
   * `value` with `text` applied to every string in it, at any depth. A string equal to one in
   * `keep` stays as it is: the BB link an alert shows on purpose. A kept string that holds a
   * secret or a credential is not kept.
   */
  data<T>(value: T, keep?: readonly string[]): Sealed<T>;
  bbHosts(): readonly string[];
}

/** `config` is read on every call, so a changed setting applies to the next string. */
export function createSealer(config: () => EgressConfig): Sealer {
  const text = (input: string) => { const c = config(); return scrub(input, c.bbHosts, c.secrets) as SafeText; };
  const redact = (input: string) => redactAll(input, config().secrets);
  return {
    text,
    redact,
    data<T>(value: T, keep: readonly string[] = []): Sealed<T> {
      const kept = new Set(keep.filter(k => redact(k) === k));
      const walk = (v: unknown): unknown => {
        if (typeof v === 'string') return kept.has(v) ? v : text(v);
        if (v === null || typeof v !== 'object') return v;
        if (Array.isArray(v)) return v.map(walk);
        // File bytes pass as they are: an image, text its encoder sealed first (`files` in the queue), or
        // run evidence whose text was checked to pass unchanged (`src/evidence/sealed.ts`).
        if (v instanceof Uint8Array) return v;
        const proto = Object.getPrototypeOf(v) as unknown;
        if (proto !== Object.prototype && proto !== null) throw new Error('Only plain data can be sealed');
        return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]));
      };
      return new Seal(walk(value) as T, [...kept]);
    },
    bbHosts: () => config().bbHosts,
  };
}
