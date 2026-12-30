/**
 * Tests — a deleted description and its links stay in the journal
 *
 * This suite pins, against the test D1, the description delete that the
 * description page and the tree share (`deleteDescription`,
 * `app/lib/description-delete.server.ts`):
 *
 *   - the delete writes a `delete` row holding every field the record
 *     had (`deleteSnapshotDiff` of the row read), with `run_id` NULL;
 *   - each entity and place link the delete removes by the schema's
 *     cascade leaves an `unlink` row with its content, so the record can
 *     be read back whole;
 *   - each link to a related description, on either side of the pair,
 *   leaves an `unlink` row against the deleted description, written
 *   before the cascade removes the pair, and the pairs are gone; a
 *   delete that does not land leaves the pairs and no row;
 *   - the tree's delete writes the same rows;
 *   - a description with children is not deleted and leaves no row;
 *   - a description edited between the read and the delete is not
 *     deleted, leaves no row, and its parent's count is not touched;
 *   - the parent's child count goes down by one and its version moves,
 *     in the batch of the delete.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, seedFederations, seedTenants, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { tenantContext, userContext, type User } from "../../app/context";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { action as descriptionPage } from "../../app/routes/_auth.admin.descriptions.$id";
import { action as descriptionTree } from "../../app/routes/_auth.admin.descriptions";
import { deleteSnapshotDiff, unlinkDiff } from "../../app/lib/stewardship.server";
import { deleteDescription } from "../../app/lib/description-delete.server";

const A = DEFAULT_TEST_TENANT_ID;
const db = () => drizzle(env.DB, { schema });

let admin: User;
let parentId: string;
let descId: string;
let repoId: string;

function context(DB: D1Database = env.DB): any {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, admin);
  ctx.set(tenantContext, makeTenantContext({ id: A }));
  (ctx as any).cloudflare = { env: { ...env, DB } };
  return ctx;
}

async function post(action: (args: any) => Promise<unknown>, params: Record<string, string>, fields: Record<string, string>) {
  try {
    return await action({
      request: new Request("http://neogranadina.fisqua.test/admin/x", {
        method: "POST",
        body: new URLSearchParams(fields),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }),
      context: context(),
      params,
    });
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
}

const description = (id: string) => db().select().from(schema.descriptions).where(eq(schema.descriptions.id, id)).get();
const journalFor = (id: string) =>
  db().select().from(schema.changelog).where(eq(schema.changelog.recordId, id)).orderBy(sql`rowid`).all();
const byId = (a: Record<string, unknown>, b: Record<string, unknown>) => ((a.id as string) < (b.id as string) ? -1 : 1);

/** Two entity links and one place link on `descId`, as stored. */
async function links() {
  const e1 = await createTestEntity({ entityCode: "ne-dd0001" });
  const e2 = await createTestEntity({ entityCode: "ne-dd0002" });
  const p = await createTestPlace({ placeCode: "nl-dd0001" });
  await db().insert(schema.descriptionEntities).values([
    { id: "de-dd-1", descriptionId: descId, entityId: e1.id, role: "creator", sequence: 0, attributes: '{"office":"Escribano"}', createdAt: 10 },
    { id: "de-dd-2", descriptionId: descId, entityId: e2.id, role: "witness", sequence: 1, honorific: "Don", createdAt: 11 },
  ]);
  await db().insert(schema.descriptionPlaces).values({ id: "dp-dd-1", descriptionId: descId, placeId: p.id, role: "mentioned", createdAt: 12 });
  const entityLinks = await db().select().from(schema.descriptionEntities).where(eq(schema.descriptionEntities.descriptionId, descId)).all();
  const placeLinks = await db().select().from(schema.descriptionPlaces).where(eq(schema.descriptionPlaces.descriptionId, descId)).all();
  return [...entityLinks, ...placeLinks] as Record<string, unknown>[];
}

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDatabase();
  await seedFederations();
  await seedTenants();
  const u = await createTestUser({ tenantId: A, isAdmin: true });
  admin = makeUserContext({ id: u.id, tenantId: A, isAdmin: true });
  repoId = (await createTestRepository({ tenantId: A, code: "repo-dd" })).id;
  parentId = (await createTestDescription({ tenantId: A, repositoryId: repoId, referenceCode: "DD", childCount: 1, descriptionLevel: "fonds" })).id;
  descId = (await createTestDescription({ tenantId: A, repositoryId: repoId, parentId, referenceCode: "DD-1", title: "Carta", descriptionLevel: "file" })).id;
  await env.DB.prepare("UPDATE descriptions SET updated_at = 5 WHERE id IN (?, ?)").bind(parentId, descId).run();
});

describe("a description delete is journalled", () => {
  it("deleting a description writes a delete row holding every field it had", async () => {
    const read = await description(descId);
    await post(descriptionPage, { id: descId }, { _action: "delete" });
    expect(await description(descId)).toBeUndefined();
    const rows = await journalFor(descId);
    const del = rows.find((r) => r.kind === "delete")!;
    expect(del).toMatchObject({ recordType: "description", userId: admin.id, runId: null });
    expect(JSON.parse(del.diff)).toEqual(deleteSnapshotDiff(read!));
  });

  it("each link the delete removes leaves an unlink row with its content", async () => {
    const stored = await links();
    await post(descriptionPage, { id: descId }, { _action: "delete" });
    const rows = await journalFor(descId);
    expect(rows.map((r) => r.kind)).toEqual(["unlink", "unlink", "unlink", "delete"]);
    expect(rows.filter((r) => r.kind === "unlink").map((r) => JSON.parse(r.diff)).sort(byId)).toEqual(stored.map(unlinkDiff).sort(byId));
    for (const r of rows) expect(r).toMatchObject({ userId: admin.id, runId: null, recordType: "description" });
  });

  it("each link to a related description leaves an unlink row against the deleted description, and the pairs go", async () => {
    const other1 = (await createTestDescription({ id: "00-dd-low", tenantId: A, repositoryId: repoId, referenceCode: "DD-2" })).id;
    const other2 = (await createTestDescription({ id: "zz-dd-high", tenantId: A, repositoryId: repoId, referenceCode: "DD-3" })).id;
    const [a1, b1] = [other1, descId].sort();
    const [a2, b2] = [other2, descId].sort();
    await db().insert(schema.descriptionLinks).values([
      { id: "dl-dd-1", tenantId: A, descriptionAId: a1, descriptionBId: b1, createdBy: admin.id, createdAt: 13 },
      { id: "dl-dd-2", tenantId: A, descriptionAId: a2, descriptionBId: b2, createdBy: null, createdAt: 14 },
      { id: "dl-dd-3", tenantId: A, descriptionAId: other1, descriptionBId: other2, createdBy: null, createdAt: 15 },
    ]);
    const stored = (await db().select().from(schema.descriptionLinks).all()).filter((l) => l.id !== "dl-dd-3") as Record<string, unknown>[];
    await post(descriptionPage, { id: descId }, { _action: "delete" });
    const rows = await journalFor(descId);
    expect(rows.map((r) => r.kind)).toEqual(["unlink", "unlink", "delete"]);
    expect(rows.slice(0, 2).map((r) => JSON.parse(r.diff)).sort(byId)).toEqual(stored.map(unlinkDiff).sort(byId));
    expect((await db().select().from(schema.descriptionLinks).all()).map((l) => l.id)).toEqual(["dl-dd-3"]);
    expect(await journalFor(other1)).toEqual([]);
  });

  it("a delete that does not land leaves the related description links and no row", async () => {
    const other = (await createTestDescription({ tenantId: A, repositoryId: repoId, referenceCode: "DD-4" })).id;
    const [a, b] = [other, descId].sort();
    await db().insert(schema.descriptionLinks).values({ id: "dl-dd-4", tenantId: A, descriptionAId: a, descriptionBId: b, createdAt: 13 });
    const raced = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            await target.prepare("UPDATE descriptions SET updated_at = 9 WHERE id = ?").bind(descId).run();
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(await deleteDescription(drizzle(raced, { schema }), { tenantId: A, descriptionId: descId, userId: admin.id, now: 20 })).toEqual({ ok: false, reason: "changed" });
    expect(await journalFor(descId)).toEqual([]);
    expect(await db().select().from(schema.descriptionLinks).all()).toHaveLength(1);
  });

  it("the tree's delete writes the same rows", async () => {
    const stored = await links();
    const read = await description(descId);
    const res = (await post(descriptionTree, {}, { _action: "delete", descriptionId: descId })) as Response;
    expect(await res.json()).toEqual({ ok: true });
    const rows = await journalFor(descId);
    expect(rows.map((r) => r.kind)).toEqual(["unlink", "unlink", "unlink", "delete"]);
    expect(JSON.parse(rows[3].diff)).toEqual(deleteSnapshotDiff(read!));
    expect(rows.slice(0, 3).map((r) => JSON.parse(r.diff)).sort(byId)).toEqual(stored.map(unlinkDiff).sort(byId));
  });

  it("a description with children is not deleted and leaves no row", async () => {
    expect(await post(descriptionPage, { id: parentId }, { _action: "delete" })).toMatchObject({ ok: false, error: "delete_blocked", count: 1 });
    const res = (await post(descriptionTree, {}, { _action: "delete", descriptionId: parentId })) as Response;
    expect(await res.json()).toEqual({ ok: false, error: "delete_blocked", count: 1 });
    expect(await description(parentId)).toBeDefined();
    expect(await journalFor(parentId)).toEqual([]);
  });

  it("a description edited between the read and the delete is not deleted and leaves no row", async () => {
    await links();
    let moved = false;
    const raced = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (!moved) {
              moved = true;
              await target.prepare("UPDATE descriptions SET title = 'Carta editada', updated_at = 9 WHERE id = ?").bind(descId).run();
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const outcome = await deleteDescription(drizzle(raced, { schema }), { tenantId: A, descriptionId: descId, userId: admin.id, now: 20 });
    expect(outcome).toEqual({ ok: false, reason: "changed" });
    expect(await journalFor(descId)).toEqual([]);
    expect(await description(descId)).toMatchObject({ title: "Carta editada" });
    expect(await db().select().from(schema.descriptionEntities).where(eq(schema.descriptionEntities.descriptionId, descId)).all()).toHaveLength(2);
    expect(await description(parentId)).toMatchObject({ childCount: 1, updatedAt: 5 });
  });

  it("the parent's child count goes down by one and its version moves, in the same batch", async () => {
    let batches = 0;
    const counted = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return (statements: D1PreparedStatement[]) => {
            batches += 1;
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(await deleteDescription(drizzle(counted, { schema }), { tenantId: A, descriptionId: descId, userId: admin.id, now: 20 })).toEqual({ ok: true });
    expect(batches).toBe(1);
    expect(await description(parentId)).toMatchObject({ childCount: 0, updatedAt: 20 });
  });

  it("a description that is not there is not_found", async () => {
    expect(await deleteDescription(db(), { tenantId: A, descriptionId: crypto.randomUUID(), userId: admin.id, now: 20 })).toEqual({ ok: false, reason: "not_found" });
  });
});

// @version v0.10.0
