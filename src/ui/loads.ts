/**
 * Runs tasks `limit` at a time, in the order they were asked. A task whose signal aborted before its
 * turn is dropped unrun. The Learning page loads stored images through one of these, so a page of
 * corrections reads and decodes one image at a time, never all of them at once.
 */
export function createQueue(limit = 1) {
  let active = 0;
  const waiting: { start: () => void; dropped: () => boolean }[] = [];
  function next() {
    while (active < limit && waiting.length) {
      const job = waiting.shift()!;
      if (job.dropped()) continue;
      active++;
      job.start();
    }
  }
  return {
    run<T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        waiting.push({
          start: () => { void task().then(resolve, reject).finally(() => { active--; next(); }); },
          dropped: () => { if (!signal?.aborted) return false; reject(signal.reason); return true; },
        });
        next();
      });
    },
    get active() { return active; },
    get waiting() { return waiting.length; },
  };
}
