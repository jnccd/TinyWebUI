/**
 * Per-provider chat-session slots.
 *
 * A local model server caches the prompt prefixes of the conversations it is
 * serving. Ten chats that wake up after tool calls and take turns at it evict
 * each other before the next round, so every round pays to prefill again.
 * Holding a slot for a whole turn -- provider requests, tools, the title
 * afterwards -- keeps the active set small enough for the server's cache.
 *
 * The limiter is deliberately separate from the provider client: a slot is
 * about a session, not one request, and a queued session waits before its
 * first request. Limit 0 means no limit. Waiters are served in order and can
 * be aborted by stopping the turn.
 */
export type Release = () => void;

interface Waiter {
  done: boolean;
  cleanup: () => void;
  resolve: (release: Release) => void;
  reject: (err: Error) => void;
}

export function createSessionLimiter() {
  const active = new Map<string, number>();
  const limits = new Map<string, number>();
  const queues = new Map<string, Waiter[]>();

  function once(key: string): Release {
    let spent = false;
    return () => {
      if (spent) return;
      spent = true;
      const left = (active.get(key) ?? 0) - 1;
      if (left > 0) active.set(key, left); else active.delete(key);
      pump(key);
    };
  }

  function pump(key: string): void {
    const queue = queues.get(key);
    if (!queue) return;
    const limit = limits.get(key) ?? 0;
    while (queue.length && (limit === 0 || (active.get(key) ?? 0) < limit)) {
      const waiter = queue.shift()!;
      if (waiter.done) continue;
      waiter.cleanup();
      active.set(key, (active.get(key) ?? 0) + 1);
      waiter.resolve(once(key));
    }
    if (!queue.length) queues.delete(key);
  }

  /**
   * Resolves to the release for one session on `key`. If `signal` aborts while
   * the session is queued, the promise rejects and nothing was granted.
   * `onWait` fires once, only when the session could not start immediately.
   */
  function acquire(key: string, limit: number, signal?: AbortSignal, onWait?: () => void): Promise<Release> {
    const normalized = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 0;
    return new Promise((resolve, reject) => {
      if (signal?.aborted) { reject(new Error('Stopped while waiting for a free session.')); return; }
      limits.set(key, normalized);

      const queue = queues.get(key) ?? [];
      queues.set(key, queue);
      let onAbort: (() => void) | undefined;
      const waiter: Waiter = {
        done: false,
        cleanup: () => {
          waiter.done = true;
          if (onAbort && signal) signal.removeEventListener('abort', onAbort);
        },
        resolve,
        reject
      };
      onAbort = () => {
        if (waiter.done) return;
        waiter.cleanup();
        const at = queue.indexOf(waiter);
        if (at >= 0) queue.splice(at, 1);
        if (!queue.length) queues.delete(key);
        reject(new Error('Stopped while waiting for a free session.'));
      };
      queue.push(waiter);
      signal?.addEventListener('abort', onAbort, { once: true });
      pump(key);
      if (!waiter.done) {
        try { onWait?.(); } catch { /* the caller's notice must not block the queue */ }
      }
    });
  }

  return { acquire };
}
