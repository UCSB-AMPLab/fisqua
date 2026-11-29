/**
 * Tests — the tree's reorder and move, each one journalled batch
 *
 * This suite pins, against the test D1, the two hierarchy writes of the
 * descriptions tree (`app/lib/description-tree.server.ts`, called from
 * `app/routes/_auth.admin.descriptions.tsx`):
 *
 *   - a reorder swaps two siblings' positions in one batch and writes an
 *     `update` row of each one's position; a reorder whose sibling moved
 *     after the read (to another position, or to another parent at the
 *     same position), or was saved, moves neither and writes no row;
 *   - a move writes one `update` row for the moved description, with its
 *     old and new place and never its version, moves both parents' child
 *     counts (not journalled: structural) and the subtree's root and
 *     depth, all in one batch;
 *   - a move raced by a move that puts the target under the moved
 *     record, or by a save of the moved record, changes nothing and
 *     writes no row (`notOwnAncestor` and the version read hold at the
 *     write);
 *   - a move rewrites the path cache of every record under it, at every
 *     depth, in the form creation writes (`parent/id`) and the form
 *     promotion writes (`parent > title`);
 *   - a move whose new parent's ancestor, or its own ancestor, moved
 *     between the read and the batch changes nothing: a move moves the
 *     versions of everything under the moved record, so the version
 *     guards see it;
 *   - the same move sent twice from one read, with the same clock, moves
 *     the subtree and the counts once: what follows the move is gated on
 *     this batch's own journal row;
 *   - the description delete still lowers its parent's count through
 *     the moved helper.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { tenantContext, userContext, type User } from "../../app/context";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { action as tree } from "../../app/routes/_auth.admin.descriptions";
import { moveDescription, notOwnAncestor } from "../../app/lib/description-tree.server";
import { deleteDescription } from "../../app/lib/description-delete.server";

const A = DEFAULT_TEST_TENANT_ID;
const db = () => drizzle(env.DB, { schema });

let admin: User;
let repoId: string;
let batches = 0;

/** The real binding, counting batches; `before` runs once, before the first batch. */
function binding(before?: string): D1Database {
  let raced = false;
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          batches += 1;
          if (before && !raced) {
            raced = true;
            await target.prepare(before).run();
          }
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function post(fields: Record<string, string>, DB: D1Database = binding()): Promise<any> {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, admin);
  ctx.set(tenantContext, makeTenantContext({ id: A }));
  (ctx as any).cloudflare = { env: { ...env, DB } };
  const res = (await tree({
    request: new Request("http://neogranadina.fisqua.test/admin/descriptions", {
      method: "POST",
      body: new URLSearchParams(fields),
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
    }),
    context: ctx,
    params: {},
  } as any)) as Response;
  return res.json();
}

const description = (id: string) => db().select().from(schema.descriptions).where(eq(schema.descriptions.id, id)).get();
const journalFor = (id: string) =>
  db().select().from(schema.changelog).where(eq(schema.changelog.recordId, id)).orderBy(sql`rowid`).all();
const pos = async (id: string) => (await description(id))!.position;
const childCount = async (id: string) => (await description(id))!.childCount;

/** One description of the test tree, at version 5. */
async function node(id: string, level: string, parentId: string | null, extra: Record<string, unknown> = {}) {
  await createTestDescription({ id, repositoryId: repoId, referenceCode: id, descriptionLevel: level, parentId, ...extra });
  await env.DB.prepare("UPDATE descriptions SET updated_at = 5 WHERE id = ?").bind(id).run();
}

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDatabase();
  const u = await createTestUser({ isAdmin: true });
  admin = makeUserContext({ id: u.id, isAdmin: true });
  repoId = (await createTestRepository({ code: "TJ" })).id;
  batches = 0;
  // R (fonds) > S1 (series, 0) > F (file) > I (item); R > S2 (series, 1); R2 (fonds)
  await node("R", "fonds", null, { childCount: 2 });
  await node("S1", "series", "R", { rootDescriptionId: "R", depth: 1, position: 0, childCount: 1, pathCache: "R/S1" });
  await node("S2", "series", "R", { rootDescriptionId: "R", depth: 1, position: 1, pathCache: "R/S2" });
  await node("F", "file", "S1", { rootDescriptionId: "R", depth: 2, childCount: 1, pathCache: "R/S1/F" });
  await node("I", "item", "F", { rootDescriptionId: "R", depth: 3, pathCache: "R/S1/F/I" });
  await node("R2", "fonds", null, { position: 1, pathCache: "R2" });
});

describe("a reorder", () => {
  it("swaps two positions in one batch and journals both", async () => {
    expect(await post({ _action: "reorder", descriptionId: "S2", direction: "up" })).toEqual({ ok: true });
    expect([await pos("S1"), await pos("S2")]).toEqual([1, 0]);
    expect(JSON.parse((await journalFor("S1"))[0].diff)).toEqual({ position: { old: 0, new: 1 } });
    expect(JSON.parse((await journalFor("S2"))[0].diff)).toEqual({ position: { old: 1, new: 0 } });
    for (const id of ["S1", "S2"]) {
      expect(await journalFor(id)).toHaveLength(1);
      expect((await journalFor(id))[0]).toMatchObject({ recordType: "description", kind: "update", userId: admin.id, runId: null });
      expect(await description(id)).toMatchObject({ updatedBy: admin.id });
    }
    expect(batches).toBe(1);
  });

  it("a reorder whose sibling moved to another parent, at the same position, moves neither and writes no row", async () => {
    const res = await post({ _action: "reorder", descriptionId: "S2", direction: "up" }, binding("UPDATE descriptions SET parent_id = 'R2' WHERE id = 'S1'"));
    expect(res).toMatchObject({ ok: false });
    expect(await description("S1")).toMatchObject({ parentId: "R2", position: 0 });
    expect(await description("S2")).toMatchObject({ parentId: "R", position: 1 });
    expect(await journalFor("S1")).toEqual([]);
    expect(await journalFor("S2")).toEqual([]);
  });

  it("a reorder whose sibling was saved after the read moves neither and writes no row", async () => {
    const res = await post({ _action: "reorder", descriptionId: "S2", direction: "up" }, binding("UPDATE descriptions SET updated_at = 9 WHERE id = 'S2'"));
    expect(res).toMatchObject({ ok: false });
    expect([await pos("S1"), await pos("S2")]).toEqual([0, 1]);
    expect(await journalFor("S2")).toEqual([]);
  });

  it("a reorder whose sibling moved after the read moves neither and writes no row", async () => {
    const res = await post({ _action: "reorder", descriptionId: "S2", direction: "up" }, binding("UPDATE descriptions SET position = 7 WHERE id = 'S1'"));
    expect(res).toMatchObject({ ok: false });
    expect([await pos("S1"), await pos("S2")]).toEqual([7, 1]);
    expect(await journalFor("S1")).toEqual([]);
    expect(await journalFor("S2")).toEqual([]);
  });
});

describe("a move", () => {
  it("writes one update row for the moved description with its old and new place", async () => {
    expect(await post({ _action: "move", descriptionId: "F", newParentId: "S2" })).toEqual({ ok: true });
    const rows = await journalFor("F");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ recordType: "description", kind: "update", userId: admin.id, runId: null });
    const diff = JSON.parse(rows[0].diff);
    expect(diff).toEqual({ parentId: { old: "S1", new: "S2" }, pathCache: { old: "R/S1/F", new: "R/S2/F" } });
    expect(Object.keys(diff)).not.toContain("updatedAt");
    expect(await journalFor("S1")).toEqual([]);
    expect(await journalFor("S2")).toEqual([]);
    expect([await childCount("S1"), await childCount("S2")]).toEqual([0, 1]);
    expect((await description("S1"))!.updatedAt).toBeGreaterThan(5);
    expect((await description("S2"))!.updatedAt).toBeGreaterThan(5);
    expect(await description("F")).toMatchObject({ parentId: "S2", updatedBy: admin.id });
    expect(batches).toBe(1);
  });

  it("rewrites the path cache of every record under it", async () => {
    await node("J", "item", "I", { rootDescriptionId: "R", depth: 4, pathCache: "R/S1/F/I/J" });
    expect(await post({ _action: "move", descriptionId: "F", newParentId: "S2" })).toEqual({ ok: true });
    expect([(await description("I"))!.pathCache, (await description("J"))!.pathCache]).toEqual(["R/S2/F/I", "R/S2/F/I/J"]);
  });

  it("rewrites a promoted descendant's path cache, which names titles after its parent's path", async () => {
    // Promotion writes `<parent path> > <title>`; creation `<parent path>/<id>`.
    await env.DB.prepare("UPDATE descriptions SET path_cache = 'R/S1/F > Carta de Pedro' WHERE id = 'I'").run();
    await node("J", "item", "I", { rootDescriptionId: "R", depth: 4, pathCache: "R/S1/F > Carta de Pedro > Anexo" });
    await node("K", "item", "J", { rootDescriptionId: "R", depth: 5, pathCache: "R/S1/F > Carta de Pedro > Anexo/K" });
    expect(await post({ _action: "move", descriptionId: "F", newParentId: "S2" })).toEqual({ ok: true });
    expect([(await description("I"))!.pathCache, (await description("J"))!.pathCache, (await description("K"))!.pathCache]).toEqual([
      "R/S2/F > Carta de Pedro",
      "R/S2/F > Carta de Pedro > Anexo",
      "R/S2/F > Carta de Pedro > Anexo/K",
    ]);
  });

  it("leaves a descendant's path cache that does not start with the moved record's path", async () => {
    await env.DB.prepare("UPDATE descriptions SET path_cache = 'R/S1/Fx/I' WHERE id = 'I'").run();
    expect(await post({ _action: "move", descriptionId: "F", newParentId: "S2" })).toEqual({ ok: true });
    expect((await description("I"))!.pathCache).toBe("R/S1/Fx/I");
  });

  it("moves the subtree's root and depth in the same batch", async () => {
    expect(await post({ _action: "move", descriptionId: "F", newParentId: "R2" })).toEqual({ ok: true });
    const diff = JSON.parse((await journalFor("F"))[0].diff);
    expect(diff).toMatchObject({
      parentId: { old: "S1", new: "R2" },
      rootDescriptionId: { old: "R", new: "R2" },
      depth: { old: 2, new: 1 },
    });
    expect(await description("F")).toMatchObject({ pathCache: "R2/F" });
    expect(await description("I")).toMatchObject({ rootDescriptionId: "R2", depth: 2, pathCache: "R2/F/I" });
    expect(await journalFor("I")).toEqual([]);
    expect([await childCount("S1"), await childCount("R2")]).toEqual([0, 1]);
    expect(batches).toBe(1);
  });

  it("a move raced by a move that puts the target under the moved record changes nothing and writes no row", async () => {
    // The request moves F under S2; the route reads both. Before the
    // batch, a concurrent write puts S2 under F.
    const res = await post({ _action: "move", descriptionId: "F", newParentId: "S2" }, binding("UPDATE descriptions SET parent_id = 'F' WHERE id = 'S2'"));
    expect(res).toEqual({ ok: false, error: "generic" });
    expect((await description("F"))!.parentId).toBe("S1");
    expect((await description("S2"))!.parentId).toBe("F");
    expect(await journalFor("F")).toEqual([]);
    expect([await childCount("S1"), await childCount("S2")]).toEqual([1, 0]);
    expect((await description("I"))!.rootDescriptionId).toBe("R");
  });

  it("a move whose description was saved after the read changes nothing and writes no row", async () => {
    const res = await post({ _action: "move", descriptionId: "F", newParentId: "S2" }, binding("UPDATE descriptions SET updated_at = 9 WHERE id = 'F'"));
    expect(res).toEqual({ ok: false, error: "generic" });
    expect(await journalFor("F")).toEqual([]);
    expect([await childCount("S1"), await childCount("S2")]).toEqual([1, 0]);
    expect(await description("S1")).toMatchObject({ updatedAt: 5 });
    expect(await description("S2")).toMatchObject({ updatedAt: 5 });
  });

  it("the same move sent twice from one read moves the subtree and the counts once", async () => {
    const args = { tenantId: A, desc: (await description("F"))!, newParent: (await description("R2"))!, userId: admin.id, now: 50 };
    expect(await moveDescription(db(), args)).toEqual({ ok: true });
    expect(await moveDescription(db(), args)).toEqual({ ok: false, reason: "changed" });
    expect(await description("I")).toMatchObject({ rootDescriptionId: "R2", depth: 2 });
    expect([await childCount("S1"), await childCount("R2")]).toEqual([0, 1]);
    expect(await journalFor("F")).toHaveLength(1);
  });

  it("a move whose new parent's ancestor moved after the read changes nothing and writes no row", async () => {
    // R2 > X > T. The request moves F under T; before its batch, X moves
    // under R, which changes T's root and depth.
    await node("X", "subfonds", "R2", { rootDescriptionId: "R2", depth: 1, pathCache: "R2/X" });
    await node("T", "series", "X", { rootDescriptionId: "R2", depth: 2, pathCache: "R2/X/T" });
    const args = { tenantId: A, desc: (await description("F"))!, newParent: (await description("T"))!, userId: admin.id, now: 50 };
    let raced = false;
    const racing = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (!raced) {
              raced = true;
              const real = drizzle(target, { schema });
              const x = (await real.select().from(schema.descriptions).where(eq(schema.descriptions.id, "X")).get())!;
              const r = (await real.select().from(schema.descriptions).where(eq(schema.descriptions.id, "R")).get())!;
              expect(await moveDescription(real, { tenantId: A, desc: x, newParent: r, userId: admin.id, now: 40 })).toEqual({ ok: true });
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(await moveDescription(drizzle(racing, { schema }), args)).toEqual({ ok: false, reason: "changed" });
    expect((await description("F"))!.parentId).toBe("S1");
    expect(await journalFor("F")).toEqual([]);
    expect(await description("T")).toMatchObject({ rootDescriptionId: "R", depth: 2 });
  });

  it("a move whose own ancestor moved after the read changes nothing and writes no row", async () => {
    // The request moves F under S2; before its batch, S1 (F's parent)
    // moves under R2, which changes F's root.
    const args = { tenantId: A, desc: (await description("F"))!, newParent: (await description("S2"))!, userId: admin.id, now: 50 };
    let raced = false;
    const racing = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (!raced) {
              raced = true;
              const real = drizzle(target, { schema });
              const s1 = (await real.select().from(schema.descriptions).where(eq(schema.descriptions.id, "S1")).get())!;
              const r2 = (await real.select().from(schema.descriptions).where(eq(schema.descriptions.id, "R2")).get())!;
              expect(await moveDescription(real, { tenantId: A, desc: s1, newParent: r2, userId: admin.id, now: 40 })).toEqual({ ok: true });
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(await moveDescription(drizzle(racing, { schema }), args)).toEqual({ ok: false, reason: "changed" });
    expect(await description("F")).toMatchObject({ parentId: "S1", rootDescriptionId: "R2" });
    expect(await journalFor("F")).toEqual([]);
  });

  it("a move moves the versions of everything under the moved record", async () => {
    await post({ _action: "move", descriptionId: "F", newParentId: "R2" });
    expect((await description("I"))!.updatedAt).toBeGreaterThan(5);
  });

  it("a move whose new parent was saved after the read changes nothing and writes no row", async () => {
    const res = await post({ _action: "move", descriptionId: "F", newParentId: "S2" }, binding("UPDATE descriptions SET updated_at = 9 WHERE id = 'S2'"));
    expect(res).toEqual({ ok: false, error: "generic" });
    expect((await description("F"))!.parentId).toBe("S1");
    expect(await journalFor("F")).toEqual([]);
  });
});

describe("notOwnAncestor", () => {
  const holds = async (descriptionId: string, newParentId: string) =>
    (await db().select({ ok: sql<number>`1` }).from(sql`(SELECT 1)`).where(notOwnAncestor(descriptionId, newParentId)).all()).length === 1;

  it("refuses the record itself and each descendant, and allows an unrelated parent", async () => {
    expect(await holds("S1", "S1")).toBe(false);
    expect(await holds("S1", "F")).toBe(false);
    expect(await holds("S1", "I")).toBe(false);
    expect(await holds("S1", "S2")).toBe(true);
    expect(await holds("S1", "R2")).toBe(true);
  });

  it("ends on a chain that already loops", async () => {
    await env.DB.prepare("UPDATE descriptions SET parent_id = 'S2' WHERE id = 'R'").run();
    expect(await holds("F", "S2")).toBe(true);
  });
});

describe("the description delete", () => {
  it("still lowers its parent's count", async () => {
    expect(await deleteDescription(db(), { tenantId: A, descriptionId: "I", userId: admin.id, now: 20 })).toEqual({ ok: true });
    expect(await description("F")).toMatchObject({ childCount: 0, updatedAt: 20 });
  });
});

// @version v0.10.0
