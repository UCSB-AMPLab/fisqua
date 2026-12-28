/**
 * Tests — the entity editor and a new office's vocabulary term
 *
 * This suite drives the entity page's save (`_auth.admin.entities.$id`)
 * against workerd's D1, with a second save landing between the first's
 * reads and its batch (`racingDb`). It pins that:
 *
 *   - two saves that name the same new office end with one term, which
 *     both records name, and both saves succeed;
 *   - a save that loses to another edit of the same record answers
 *     `conflict` and leaves no term behind;
 *   - the terms' counts are written in the save's batch, so a second
 *     save landing after the first's batch leaves both counted, and a
 *     move from one office to another recounts both terms;
 *   - a typed office leaves the term link out of the journal, whether
 *     the term existed or the save wrote it;
 *   - a save that loses to another save of the same record in the same
 *     millisecond (both writing the same next version) answers
 *     `conflict` and touches no term row, neither the term it leaves nor
 *     the one it names;
 *   - right after the save's batch commits, before the action returns,
 *     the counts of the term left and the term joined are already right.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestEntity } from "../helpers/entities";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { racingDb } from "../helpers/racing-d1";
import { tenantContext, userContext, type User } from "../../app/context";

const own = (id: string) => env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID, id).run();
const versionOf = async (id: string) => (await env.DB.prepare("SELECT updated_at AS u FROM entities WHERE id = ?").bind(id).first<{ u: number }>())!.u;
/**
 * A D1 binding that runs `hook` once, right after the first statement
 * outside a batch whose SQL matches `at` runs, once its first batch has
 * committed: a second request landing between a count read after the
 * batch and the write of that count. A save that counts inside its batch
 * reads no such statement, and `fired` stays false.
 */
function afterBatchThenOne(at: RegExp, hook: () => Promise<void>): { db: D1Database; fired: () => boolean } {
  let batched = false;
  let fired = false;
  const wrap = (stmt: D1PreparedStatement, q: string): D1PreparedStatement =>
    new Proxy(stmt, {
      get(target, prop) {
        if (prop === "bind") return (...args: unknown[]) => wrap(target.bind(...args), q);
        if (prop === "all" || prop === "first" || prop === "raw" || prop === "run") {
          return async (...args: unknown[]) => {
            const out = await (target as any)[prop](...args);
            if (batched && !fired && at.test(q)) {
              fired = true;
              await hook();
            }
            return out;
          };
        }
        const v = (target as any)[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
  const db = new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          const out = await target.batch(stmts);
          batched = true;
          return out;
        };
      }
      if (prop === "prepare") return (q: string) => wrap(target.prepare(q), q);
      const v = (target as any)[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
  return { db, fired: () => fired };
}

const count = async (q: string) => (await env.DB.prepare(q).first<{ n: number }>())!.n;

/** A D1 binding that runs `hook` once, right after its first batch commits. */
function afterFirstBatch(hook: () => Promise<void>): D1Database {
  let fired = false;
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          const out = await target.batch(stmts);
          if (!fired) {
            fired = true;
            await hook();
          }
          return out;
        };
      }
      const v = (target as any)[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

const termRow = async (canonical: string) => env.DB.prepare("SELECT updated_at AS u, entity_count AS n FROM vocabulary_terms WHERE canonical = ?").bind(canonical).first<{ u: number; n: number }>();

describe("the entity editor and a new office's term", () => {
  let admin: User;
  let a: string;
  let b: string;
  beforeAll(applyMigrations);
  afterEach(() => {
    vi.restoreAllMocks();
  });
  beforeEach(async () => {
    await cleanDatabase();
    admin = makeUserContext({ id: (await createTestUser({ isAdmin: true })).id, isAdmin: true, tenantId: DEFAULT_TEST_TENANT_ID });
    a = (await createTestEntity({ entityCode: "ne-et0001", displayName: "Pedro" })).id;
    b = (await createTestEntity({ entityCode: "ne-et0002", displayName: "Juan" })).id;
    await own(a);
    await own(b);
  });

  const save = async (id: string, fields: Record<string, string>, db: D1Database = env.DB) => {
    const { action } = await import("../../app/routes/_auth.admin.entities.$id");
    const ctx: any = new RouterContextProvider();
    ctx.set(userContext, admin);
    ctx.set(tenantContext, makeTenantContext({ id: DEFAULT_TEST_TENANT_ID, authoritiesEnabled: true }));
    ctx.cloudflare = { env: { ...env, DB: db } };
    const body = new URLSearchParams({ _action: "update", _updatedAt: String(await versionOf(id)), ...fields });
    return (await action({ request: new Request(`http://neogranadina.fisqua.test/admin/entities/${id}`, { method: "POST", body, headers: { "Content-Type": "application/x-www-form-urlencoded" } }), context: ctx, params: { id } } as any)) as any;
  };

  it("links two saves naming the same new office to one term", async () => {
    let second: unknown;
    const raced = racingDb(async () => {
      second = await save(b, { primaryFunction: "alcalde pedáneo" });
    });
    const first = await save(a, { primaryFunction: "alcalde pedáneo" }, raced);
    expect(second).toMatchObject({ ok: true });
    expect(first).toMatchObject({ ok: true });
    expect(await count("SELECT COUNT(*) AS n FROM vocabulary_terms WHERE canonical = 'alcalde pedáneo'")).toBe(1);
    expect(await count("SELECT COUNT(DISTINCT primary_function_id) AS n FROM entities WHERE id IN ('" + a + "', '" + b + "')")).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM entities WHERE primary_function_id IS NULL AND id IN ('" + a + "', '" + b + "')")).toBe(0);
    expect(await count("SELECT entity_count AS n FROM vocabulary_terms WHERE canonical = 'alcalde pedáneo'")).toBe(2);
  });

  it("leaves no term behind when the save loses to another edit", async () => {
    const raced = racingDb(async () => {
      await env.DB.prepare("UPDATE entities SET updated_at = updated_at + 9, history = 'newer' WHERE id = ?").bind(a).run();
    });
    expect(await save(a, { primaryFunction: "alguacil mayor" }, raced)).toMatchObject({ ok: false, error: "conflict" });
    expect(await count("SELECT COUNT(*) AS n FROM vocabulary_terms")).toBe(0);
  });

  it("counts both records when a second save of the office lands after the first's batch", async () => {
    let second: unknown;
    const { db, fired } = afterBatchThenOne(/count\(\*\)/i, async () => {
      second = await save(b, { primaryFunction: "regidor" });
    });
    expect(await save(a, { primaryFunction: "regidor" }, db)).toMatchObject({ ok: true });
    if (!fired()) second = await save(b, { primaryFunction: "regidor" });
    expect(second).toMatchObject({ ok: true });
    expect(await count("SELECT COUNT(*) AS n FROM vocabulary_terms WHERE canonical = 'regidor'")).toBe(1);
    expect(await count("SELECT entity_count AS n FROM vocabulary_terms WHERE canonical = 'regidor'")).toBe(2);
  });

  it("recounts the office a record leaves and the one it joins", async () => {
    expect(await save(a, { primaryFunction: "alcalde" })).toMatchObject({ ok: true });
    expect(await save(b, { primaryFunction: "regidor" })).toMatchObject({ ok: true });
    expect(await count("SELECT entity_count AS n FROM vocabulary_terms WHERE canonical = 'alcalde'")).toBe(1);
    expect(await count("SELECT entity_count AS n FROM vocabulary_terms WHERE canonical = 'regidor'")).toBe(1);
    expect(await save(a, { primaryFunction: "regidor" })).toMatchObject({ ok: true });
    expect(await count("SELECT entity_count AS n FROM vocabulary_terms WHERE canonical = 'alcalde'")).toBe(0);
    expect(await count("SELECT entity_count AS n FROM vocabulary_terms WHERE canonical = 'regidor'")).toBe(2);
  });

  it("touches no term row when it loses to a save of the same record in the same millisecond", async () => {
    await env.DB.prepare("INSERT INTO vocabulary_terms (id, federation_id, canonical, status, entity_count, created_at, updated_at) VALUES ('t-alcalde', ?, 'alcalde', 'approved', 1, 1, 1), ('t-regidor', ?, 'regidor', 'approved', 0, 1, 1)")
      .bind(DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_FEDERATION_ID)
      .run();
    await env.DB.prepare("UPDATE entities SET primary_function = 'alcalde', primary_function_id = 't-alcalde' WHERE id = ?").bind(a).run();
    // One clock for both saves: each writes the same next version.
    vi.spyOn(Date, "now").mockReturnValue((await versionOf(a)) + 5000);
    // The winner changes no office, so it writes neither term the loser
    // would recount: a recount by the loser, of the term it leaves or
    // the one it names, would show on either row.
    let winner: unknown;
    const raced = racingDb(async () => {
      winner = await save(a, { history: "Vecino de Tunja" });
    });
    const alcalde = await termRow("alcalde");
    const regidor = await termRow("regidor");
    expect(await save(a, { primaryFunction: "regidor" }, raced)).toMatchObject({ ok: false, error: "conflict" });
    expect(winner).toMatchObject({ ok: true });
    expect(await termRow("alcalde")).toEqual(alcalde);
    expect(await termRow("regidor")).toEqual(regidor);
  });

  it("has both counts right as soon as its batch commits", async () => {
    expect(await save(a, { primaryFunction: "alcalde" })).toMatchObject({ ok: true });
    expect(await save(b, { primaryFunction: "regidor" })).toMatchObject({ ok: true });
    let atCommit: unknown;
    const db = afterFirstBatch(async () => {
      atCommit = { alcalde: (await termRow("alcalde"))!.n, regidor: (await termRow("regidor"))!.n };
    });
    expect(await save(a, { primaryFunction: "regidor" }, db)).toMatchObject({ ok: true });
    expect(atCommit).toEqual({ alcalde: 0, regidor: 2 });
    expect(await save(b, { primaryFunction: "alcalde" })).toMatchObject({ ok: true });
    expect((await termRow("alcalde"))!.n).toBe(1);
    expect((await termRow("regidor"))!.n).toBe(1);
  });

  it("leaves the term link out of the journal whether the term existed or the save wrote it", async () => {
    expect(await save(a, { primaryFunction: "regidor" })).toMatchObject({ ok: true });
    expect(await save(b, { primaryFunction: "regidor" })).toMatchObject({ ok: true });
    const diffs = (await env.DB.prepare("SELECT diff FROM changelog WHERE record_type = 'entity' AND kind = 'update' ORDER BY rowid").all<{ diff: string }>()).results.map((r) => JSON.parse(r.diff));
    expect(diffs.length).toBe(2);
    for (const d of diffs) {
      expect(d.primaryFunction).toMatchObject({ new: "regidor" });
      expect(Object.keys(d)).not.toContain("primaryFunctionId");
    }
  });
});

// @version v0.12.0
