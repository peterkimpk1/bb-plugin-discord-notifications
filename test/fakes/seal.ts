/** Sealers for tests. Production has exactly one, built from settings in `server.ts`. */
import { createSealer, type Sealer } from '../../src/egress.ts';

export const sealer = (bbHosts: readonly string[] = [], secrets: readonly string[] = []): Sealer => createSealer(() => ({ secrets, bbHosts }));
/** No configured secret and no BB host: only the built-in credential, home path and link rules. */
export const seal = sealer();
