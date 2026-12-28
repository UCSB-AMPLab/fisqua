/**
 * Invocation queries — one count of D1 statements for a whole Worker invocation
 *
 * This module deals with the limit D1 sets on one Worker invocation:
 * 1,000 queries, every statement of a batch counted. The scheduled
 * handler runs several steps in one invocation (the pipeline sweep, the
 * review-run sweep, the notification sweep), so they share one count:
 * `countInvocationQueries` wraps the D1 binding once, every step reads
 * and writes through the wrapped binding, and each statement prepared
 * through it is counted. `left` is what remains under the limit, less a
 * margin kept for the handler's own reads; the notification sweep, which
 * runs last, takes that as its budget. A request handler that writes in
 * one large batch counts its own statements the same way and asks
 * `fitsInvocation` before it writes, with the reads it may still make
 * and those the request's middlewares made before it began counting
 * (`REQUEST_MIDDLEWARE_READS`).
 *
 * @version v0.12.0
 */

/** The most D1 queries one Worker invocation may make. */
export const INVOCATION_QUERY_LIMIT = 1000;

/** The queries kept back under the limit for the handler's own reads. */
export const INVOCATION_QUERY_MARGIN = 20;

/** The reads a request's middlewares may make before a handler starts counting its own. */
export const REQUEST_MIDDLEWARE_READS = 20;

/** A D1 binding whose statements are counted, with the count. */
export interface InvocationCounter {
  d1: D1Database;
  /** The statements prepared through `d1` so far. */
  used(): number;
  /** The statements left under the limit, less the margin; never negative. */
  left(): number;
}

/** Wraps `d1` so every statement prepared through it is counted (module header). */
export function countInvocationQueries(d1: D1Database): InvocationCounter {
  let n = 0;
  const counted = new Proxy(d1, {
    get(target, prop) {
      if (prop === "prepare") {
        return (query: string) => {
          n += 1;
          return target.prepare(query);
        };
      }
      if (prop === "exec") {
        return (query: string) => {
          n += 1;
          return target.exec(query);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    d1: counted,
    used: () => n,
    left: () => Math.max(0, INVOCATION_QUERY_LIMIT - INVOCATION_QUERY_MARGIN - n),
  };
}

/** Whether `more` statements, after those counted, stay under the limit less the margin. */
export function fitsInvocation(counter: InvocationCounter, more: number): boolean {
  return more <= counter.left();
}

// @version v0.12.0
