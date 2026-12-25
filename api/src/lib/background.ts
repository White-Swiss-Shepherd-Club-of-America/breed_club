import type { Context } from "hono";

/** Work scheduled per request that nobody has waited for yet. */
const scheduled = new WeakMap<Context, Promise<void>[]>();

/**
 * Schedule work that must outlive the response without dropping it.
 *
 * Cloudflare Workers may cancel a request's execution context as soon as the
 * response is returned, so a bare `promise.catch(() => {})` is not guaranteed
 * to run — that is how health-rating recomputes silently went missing. The
 * correct idiom is `executionCtx.waitUntil`.
 *
 * `c.executionCtx` is a getter that THROWS ("This context has no
 * ExecutionContext") outside the Workers runtime — under vitest, `app.fetch`
 * without a third argument, or plain Node. Guarding here keeps that platform
 * detail out of every call site.
 *
 * Failures are always logged. Swallowing them with an empty catch is what made
 * the original bug invisible.
 *
 * The request's database connection stays open until this work has settled, see
 * `closeAfterBackground`. Work that uses `db` must therefore be scheduled here,
 * not with `executionCtx.waitUntil` directly.
 */
export function scheduleBackground(c: Context, work: Promise<unknown>, label: string): void {
  const kept = keepAlive(c, work, label);
  const others = scheduled.get(c);
  if (others) others.push(kept);
  else scheduled.set(c, [kept]);
}

/**
 * Close what background work depends on, once all work scheduled for this
 * request has settled, including work that fails or that other work scheduled.
 * Does not hold up the response.
 */
export function closeAfterBackground(c: Context, close: () => Promise<void>, label: string): void {
  const closeWhenDone = async () => {
    const work = scheduled.get(c) ?? [];
    while (work.length > 0) await Promise.all(work.splice(0));
    await close();
  };
  keepAlive(c, closeWhenDone(), label);
}

/** Keeps the Worker running until `work` settles, and logs its failure. */
function keepAlive(c: Context, work: Promise<unknown>, label: string): Promise<void> {
  const guarded = work.then(
    () => {},
    (err) => console.error(`${label} failed:`, err)
  );
  try {
    c.executionCtx.waitUntil(guarded);
  } catch {
    // No ExecutionContext — the promise is already running; nothing to await.
  }
  return guarded;
}
