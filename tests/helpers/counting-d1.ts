/**
 * Test helper — a D1 binding that counts what one request asks of it
 *
 * This module deals with D1's limits for one invocation: the number of
 * queries, where each statement of a batch counts, and the number of
 * values bound to a statement, and the size of the statement (at most
 * 100,000 bytes) and of each bound value (at most 2,000,000).
 * `countingD1` wraps the test binding; a
 * suite passes `drizzle(counted.db)` to a function and then reads
 * `statements()`, `maxParams()`, `maxBytes()` and `maxValueBytes()`.
 *
 * @version v0.12.0
 */
const bytesOf = (value: unknown) => (typeof value === "string" ? new TextEncoder().encode(value).length : 8);

export function countingD1(base: D1Database): { db: D1Database; statements: () => number; maxParams: () => number; maxBytes: () => number; maxValueBytes: () => number } {
  let statements = 0;
  let maxParams = 0;
  let maxBytes = 0;
  let maxValueBytes = 0;
  const realOf = new WeakMap<object, D1PreparedStatement>();
  const wrap = (stmt: D1PreparedStatement): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, prop) {
        if (prop === "bind") {
          return (...values: unknown[]) => {
            maxParams = Math.max(maxParams, values.length);
            maxValueBytes = Math.max(maxValueBytes, ...values.map(bytesOf));
            return wrap(target.bind(...values));
          };
        }
        if (prop === "all" || prop === "raw" || prop === "first" || prop === "run") {
          return (...args: unknown[]) => {
            statements += 1;
            return (target as any)[prop](...args);
          };
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    realOf.set(proxy, stmt);
    return proxy;
  };
  const db = new Proxy(base, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          maxBytes = Math.max(maxBytes, bytesOf(query));
          return wrap(target.prepare(query));
        };
      }
      if (prop === "batch") {
        return (list: D1PreparedStatement[]) => {
          statements += list.length;
          return target.batch(list.map((s) => realOf.get(s) ?? s));
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db, statements: () => statements, maxParams: () => maxParams, maxBytes: () => maxBytes, maxValueBytes: () => maxValueBytes };
}

// @version v0.12.0
