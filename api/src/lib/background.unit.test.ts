import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeAfterBackground, scheduleBackground } from "./background.js";

/** A promise that is settled by hand. */
function deferred() {
  let resolve!: () => void;
  let reject!: (err: Error) => void;
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const tick = () => new Promise((resolve) => setTimeout(resolve));

describe("closing after background work", () => {
  const close = vi.fn(async () => {});
  let logged: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    close.mockClear();
    logged = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => logged.mockRestore());

  /** Runs a request whose handler schedules the given work, then closes. */
  const request = async (schedule: (add: (work: Promise<unknown>) => void) => void, ctx?: ExecutionContext) => {
    const app = new Hono();
    app.use(async (c, next) => {
      await next();
      closeAfterBackground(c, close, "close");
    });
    app.get("/", (c) => {
      schedule((work) => scheduleBackground(c, work, "job"));
      return c.text("ok");
    });
    return app.request("/", undefined, {}, ctx);
  };

  it("closes right away when there is none", async () => {
    await request(() => {});
    await tick();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("answers first, and closes when all of it is done", async () => {
    const one = deferred();
    const two = deferred();
    const res = await request((add) => {
      add(one.promise);
      add(two.promise);
    });
    expect(res.status).toBe(200);

    one.resolve();
    await tick();
    expect(close).not.toHaveBeenCalled();

    two.resolve();
    await tick();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("does not let failing work cut other work short", async () => {
    const failing = deferred();
    const slow = deferred();
    await request((add) => {
      add(failing.promise);
      add(slow.promise);
    });

    failing.reject(new Error("no"));
    await tick();
    expect(close).not.toHaveBeenCalled();

    slow.resolve();
    await tick();
    expect(close).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledExactlyOnceWith("job failed:", expect.any(Error));
  });

  it("waits for work that other work schedules", async () => {
    const first = deferred();
    const second = deferred();
    await request((add) => add(first.promise.then(() => add(second.promise))));

    first.resolve();
    await tick();
    expect(close).not.toHaveBeenCalled();

    second.resolve();
    await tick();
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("keeps the Worker alive until it has closed", async () => {
    const work = deferred();
    const kept: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => kept.push(p), passThroughOnException: () => {}, props: {} };
    await request((add) => add(work.promise), ctx as unknown as ExecutionContext);

    work.resolve();
    await Promise.all(kept);
    expect(close).toHaveBeenCalledTimes(1);
  });
});
