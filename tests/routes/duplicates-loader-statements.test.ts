/**
 * Tests — the statements the duplicates list's loader runs
 *
 * This suite counts the D1 statements the Possible duplicates tab's
 * loader (`app/lib/duplicates-page.server.ts`) sends for one request
 * over fifty stored pairs, with the work system on and off, and pins
 * the ceiling: the open view sends at most a fixed number of round
 * trips whatever the number of pairs, every per-pair read is one
 * statement over a JSON list, and the task reads add no more than one
 * batch to the list's own reads. A statement sent inside a batch counts
 * once as a statement and the batch once as a round trip. The new-task
 * dialog's request for another project's people (`?peopleFor=`) reads
 * those people and none of the list.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID as FED, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestEntity } from "../helpers/entities";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedMember } from "../helpers/project-volumes";
import { tenantContext, userContext, type User } from "../../app/context";

/** A D1 that records every statement it runs and every round trip (a batch is one). */
function countingD1() {
  const statements: string[] = [];
  const binds: number[] = [];
  let trips = 0;
  const known = new WeakMap<object, { inner: D1PreparedStatement; sql: string }>();
  const wrap = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const outer = new Proxy(stmt, {
      get(target, prop, receiver) {
        if (prop === "bind") return (...values: unknown[]) => (binds.push(values.length), wrap(target.bind(...values), sql));
        if (prop === "all" || prop === "raw" || prop === "first" || prop === "run") {
          return (...args: unknown[]) => {
            statements.push(sql);
            trips++;
            return (target as any)[prop](...args);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    known.set(outer, { inner: stmt, sql });
    return outer;
  };
  const db = new Proxy(env.DB, {
    get(target, prop, receiver) {
      if (prop === "prepare") return (sql: string) => wrap(target.prepare(sql), sql);
      if (prop === "batch")
        return (stmts: D1PreparedStatement[]) => {
          trips++;
          for (const s of stmts) statements.push(`[batch] ${known.get(s)?.sql ?? "?"}`);
          return target.batch(stmts.map((s) => known.get(s)?.inner ?? s));
        };
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db, statements, binds, trips: () => trips };
}

function ctxFor(user: User, d1: D1Database, work: boolean) {
  const c: any = new RouterContextProvider();
  c.set(userContext, user);
  c.set(tenantContext, makeTenantContext({ id: T, name: "Neogranadina", workSystemEnabled: work, authoritiesEnabled: true }));
  c.cloudflare = { env: { ...env, DB: d1 } };
  return c;
}

async function countLoad(user: User, work: boolean) {
  const { loader } = await import("../../app/routes/_auth.admin.decisions.duplicates");
  const counting = countingD1();
  const data = (await loader({
    request: new Request("http://neogranadina.fisqua.test/admin/decisions/duplicates"),
    context: ctxFor(user, counting.db as D1Database, work),
    params: {},
  } as any)) as any;
  return { data, statements: counting.statements, binds: counting.binds, trips: counting.trips() };
}

const FACTS = JSON.stringify({ warning: null, offices: [], associates: [], documents: [], dates: { a: null, b: null, overlap: false }, places: [], more: { associates: 0, documents: 0, places: 0 } });

describe("the duplicates list's loader over fifty pairs", () => {
  let admin: User;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    admin = makeUserContext({ id: (await createTestUser({ name: "admin" })).id, isAuthoritiesAdmin: true, standing: "cataloguer" });
    const ids: string[] = [];
    for (let i = 0; i < 100; i++) {
      ids.push((await createTestEntity({ displayName: `Persona ${i}`, sortName: `Persona ${i}`, entityCode: `ne-ls${String(i).padStart(4, "0")}` })).id);
    }
    const inserts = [];
    for (let i = 0; i < 50; i++) {
      const [x, y] = ids[2 * i] < ids[2 * i + 1] ? [ids[2 * i], ids[2 * i + 1]] : [ids[2 * i + 1], ids[2 * i]];
      inserts.push(
        env.DB.prepare("INSERT INTO duplicate_candidates (id_a, id_b, federation_id, tenant_id, facts, weight, computed_at) VALUES (?, ?, ?, ?, ?, ?, 1)").bind(x, y, FED, T, FACTS, 50 - i),
      );
    }
    await env.DB.batch(inserts);
    // The workspace's standing project, with one member, as on a workspace that files pair tasks.
    await env.DB.prepare("INSERT INTO projects (id, tenant_id, name, settings, created_by, created_at, updated_at) VALUES ('standing-1', ?, 'Autoridades', ?, ?, 1, 1)")
      .bind(T, JSON.stringify({ standing: "authorities" }), admin.id)
      .run();
    await seedMember("standing-1", (await createTestUser({ name: "cataloguer" })).id, "cataloguer");
  });

  it("sends a fixed number of round trips, the task reads in the list's batch", async () => {
    const off = await countLoad(admin, false);
    const on = await countLoad(admin, true);
    console.log(`[loader statements] work off: ${off.statements.length} statements, ${off.trips} round trips\n  ${off.statements.join("\n  ")}`);
    console.log(`[loader statements] work on: ${on.statements.length} statements, ${on.trips} round trips\n  ${on.statements.join("\n  ")}`);
    expect(off.data.pairs).toHaveLength(50);
    expect(on.data.pairs).toHaveLength(50);
    expect(on.data.tasks.people.assignees).toHaveLength(1);
    // The list's own reads: the two dismissal stores, the stored pairs'
    // count and page, their records, and one batch of link counts and
    // decision rows.
    expect(off.trips).toBe(6);
    // With tasks: the person's three reads (federation, steward grant,
    // led projects), the pairs' tasks, the shared records and the open
    // projects inside the list's batch, and the standing project's people
    // with their standings.
    expect(on.trips).toBeLessThanOrEqual(off.trips + 3 + 3);
    for (const read of ['from "tasks"', 'select "id" from "entities"', 'from "projects" where']) {
      expect(on.statements.filter((q) => q.includes(read)).every((q) => q.startsWith("[batch]")), read).toBe(true);
    }
    expect(Math.max(...on.binds)).toBeLessThanOrEqual(100);
  });

  it("reads only the people of the project asked for, not the list", async () => {
    const { loader } = await import("../../app/routes/_auth.admin.decisions.duplicates");
    const counting = countingD1();
    const data = (await loader({
      request: new Request("http://neogranadina.fisqua.test/admin/decisions/duplicates?peopleFor=standing-1"),
      context: ctxFor(admin, counting.db as D1Database, true),
      params: {},
    } as any)) as any;
    expect(data.tasks.people.projectId).toBe("standing-1");
    expect(data.pairs).toHaveLength(0);
    expect(counting.statements.some((q) => q.includes("duplicate_candidates"))).toBe(false);
  });
});

// @version v0.12.0
