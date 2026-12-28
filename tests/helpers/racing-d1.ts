/**
 * Test helper — a D1 binding with a request landing in between
 *
 * This module deals with simulating a second request that commits
 * between a write's checks and its batch. `racingDb(hook)` wraps the
 * test D1 binding: the first `batch` sent through it runs `hook` first
 * (once), then sends the batch; every other call goes straight through.
 * A suite builds a Drizzle client or a route context over it to pin
 * that a guard inside the batch refuses what the earlier reads allowed.
 * `racingAfter(matches, hook)` runs the hook once the first statement
 * whose text `matches` has been answered, before its caller goes on, for
 * a change made between two reads. Given the database of another such
 * call, the two changes are made in turn.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { env } from "cloudflare:test";

export function racingDb(hook: () => Promise<void>): D1Database {
  let fired = false;
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          if (!fired) {
            fired = true;
            await hook();
          }
          return target.batch(stmts);
        };
      }
      const v = (target as any)[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

export function racingAfter(matches: (query: string) => boolean, hook: () => Promise<void>, base: D1Database = env.DB): { db: D1Database; fired: () => boolean } {
  let fired = false;
  const slow = (stmt: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, prop) {
        const v = (target as any)[prop];
        if (prop === "bind") return (...values: unknown[]) => slow(target.bind(...values));
        if (prop === "all" || prop === "first" || prop === "raw" || prop === "run") {
          return async (...a: unknown[]) => {
            const out = await v.apply(target, a);
            if (!fired) {
              fired = true;
              await hook();
            }
            return out;
          };
        }
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  const db = new Proxy(base, {
    get(target, prop) {
      if (prop === "prepare") return (q: string) => (!fired && matches(q) ? slow(target.prepare(q)) : target.prepare(q));
      const v = (target as any)[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { db, fired: () => fired };
}

// @version v0.12.0
