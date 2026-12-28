/**
 * Test helper — a D1 binding that records what it is asked
 *
 * This module deals with checking the stage reads' two promises: that
 * they read in chunks and that they write nothing. `recordingD1` wraps
 * the test D1 binding and records, for every statement prepared through
 * it, the SQL text and the number of values bound to it, and when each
 * one starts and ends running. A suite passes `drizzle(recorded.db)` to
 * a read and then inspects `recorded.statements`.
 *
 * A batch is one entry there; `recorded.batched` has the SQL text and
 * the number of values of each statement sent in one.
 *
 * `isWrite` says whether a statement's SQL writes.
 *
 * @version v0.12.0
 */
import { env } from "cloudflare:test";

export interface RecordedStatement {
  sql: string;
  binds: number;
  startedAt: number;
  endedAt: number;
}

let clock = 0;

export function recordingD1(base: D1Database = env.DB): { db: D1Database; statements: RecordedStatement[]; batched: Array<{ sql: string; binds: number }> } {
  const batched: Array<{ sql: string; binds: number }> = [];
  const prepared = new WeakMap<object, { sql: string; binds: number }>();
  const statements: RecordedStatement[] = [];
  const wrapStatement = (sqlText: string, stmt: D1PreparedStatement, binds: number): D1PreparedStatement => {
    const proxy = new Proxy(stmt, {
      get(target, prop, receiver) {
        if (prop === "bind") {
          return (...values: unknown[]) => wrapStatement(sqlText, target.bind(...values), values.length);
        }
        if (prop === "all" || prop === "raw" || prop === "first" || prop === "run") {
          return async (...args: unknown[]) => {
            const rec: RecordedStatement = { sql: sqlText, binds, startedAt: ++clock, endedAt: 0 };
            statements.push(rec);
            try {
              return await (target as any)[prop](...args);
            } finally {
              rec.endedAt = ++clock;
            }
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    prepared.set(proxy, { sql: sqlText, binds });
    return proxy;
  };
  const db = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "prepare") return (sqlText: string) => wrapStatement(sqlText, target.prepare(sqlText), 0);
      if (prop === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          statements.push({ sql: "BATCH", binds: 0, startedAt: ++clock, endedAt: ++clock });
          for (const s of stmts) if (prepared.has(s)) batched.push(prepared.get(s)!);
          return target.batch(stmts);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db, statements, batched };
}

/** Whether `sqlText` writes. */
export function isWrite(sqlText: string): boolean {
  return /^\s*(insert|update|delete|replace|create|drop|alter)\b/i.test(sqlText) || sqlText === "BATCH";
}

// @version v0.12.0
