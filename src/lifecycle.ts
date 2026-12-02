/**
 * Waiting that always ends. A background service must return from `start` soon after its signal
 * aborts, or the host reports that the service did not stop. So every await inside a service either
 * takes the stop signal itself or goes through `bounded`.
 */

/** Why a bounded wait ended without its result. */
export class Stopped extends Error {
  override name = 'Stopped';
  readonly reason: 'stopped' | 'deadline';
  constructor(reason: 'stopped' | 'deadline') {
    super(reason === 'stopped' ? 'cancelled' : 'timed out');
    this.reason = reason;
  }
}

/**
 * `work`, unless `signal` aborts or `ms` passes first; then it rejects with `Stopped`, whether or not
 * `work` can be cancelled. For calls that take no signal, such as the BB SDK's. The abandoned work
 * keeps running; its late result or error is dropped.
 */
export function bounded<T>(work: Promise<T>, signal: AbortSignal | undefined, ms: number): Promise<T> {
  if (signal?.aborted) {
    work.catch(() => undefined);
    return Promise.reject(new Stopped('stopped'));
  }
  return new Promise<T>((resolve, reject) => {
    const done = (settle: () => void) => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); settle(); };
    const onAbort = () => done(() => reject(new Stopped('stopped')));
    const timer = setTimeout(() => done(() => reject(new Stopped('deadline'))), ms);
    timer.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
    work.then(value => done(() => resolve(value)), error => done(() => reject(error)));
  });
}

/** Resolves true when `work` did, false when `signal` aborted first. Never rejects. */
export function untilStopped(work: Promise<unknown>, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) { work.catch(() => undefined); return Promise.resolve(false); }
  return new Promise<boolean>(resolve => {
    const onAbort = () => resolve(false);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(() => true, () => true).then(finished => { signal.removeEventListener('abort', onAbort); resolve(finished); });
  });
}
