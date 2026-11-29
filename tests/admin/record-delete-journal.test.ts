/**
 * Tests — deleted entities, places and repositories stay in the journal
 *
 * This suite pins, against the test D1, that the hand deletes of an
 * entity, a place and a repository write a `delete` row of the
 * stewardship journal in the batch of the delete:
 *
 *   - the row's diff holds every field the record had
 *     (`deleteSnapshotDiff` of the row read), with `run_id` NULL; an
 *     entity's or place's ledger row is still written beside it;
 *   - a delete refused (a record with links, a merge's survivor, a
 *     record saved since the read) writes no row;
 *   - a repository with descriptions, or the workspace's last one, is not
 *     deleted and leaves no row; a repository saved since the read is
 *     not deleted, leaves no row, and `deleteRepository` answers
 *     `changed`.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { and, eq, sql } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { tenantContext, userContext, type User } from "../../app/context";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { action as entityPage } from "../../app/routes/_auth.admin.entities.$id";
import { action as placePage } from "../../app/routes/_auth.admin.places.$id";
import { action as repositoryPage } from "../../app/routes/_auth.admin.repositories.$id";
import { deleteSnapshotDiff } from "../../app/lib/stewardship.server";
import { deleteRepository } from "../../app/lib/repository-writes.server";

const A = DEFAULT_TEST_TENANT_ID;
const db = () => drizzle(env.DB, { schema });

let admin: User;

/** The real binding; `before` runs once, before the first batch. */
function binding(before?: string): D1Database {
  let raced = false;
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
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

async function post(action: (args: any) => Promise<unknown>, id: string, DB: D1Database = env.DB): Promise<any> {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, admin);
  ctx.set(tenantContext, makeTenantContext({ id: A, multiRepositoryEnabled: true }));
  (ctx as any).cloudflare = { env: { ...env, DB } };
  try {
    return await action({
      request: new Request(`http://neogranadina.fisqua.test/admin/x/${id}`, {
        method: "POST",
        body: new URLSearchParams({ _action: "delete" }),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }),
      context: ctx,
      params: { id },
    });
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
}

const journalFor = (id: string) =>
  db().select().from(schema.changelog).where(eq(schema.changelog.recordId, id)).orderBy(sql`rowid`).all();
const ledger = (id: string) =>
  db()
    .select()
    .from(schema.authorityOperations)
    .where(and(eq(schema.authorityOperations.sourceId, id), eq(schema.authorityOperations.operation, "delete")))
    .all();
const entity = (id: string) => db().select().from(schema.entities).where(eq(schema.entities.id, id)).get();
const place = (id: string) => db().select().from(schema.places).where(eq(schema.places.id, id)).get();
const repository = (id: string) => db().select().from(schema.repositories).where(eq(schema.repositories.id, id)).get();

let repoId: string;

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDatabase();
  const u = await createTestUser({ isAdmin: true });
  admin = makeUserContext({ id: u.id, isAdmin: true });
  repoId = (await createTestRepository({ code: "RD" })).id;
});

describe("an entity delete", () => {
  it("writes a delete row holding every field it had, beside the ledger row", async () => {
    const id = (await createTestEntity({ entityCode: "ne-rd0001" })).id;
    const read = await entity(id);
    await post(entityPage, id);
    expect(await entity(id)).toBeUndefined();
    const rows = await journalFor(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ recordType: "entity", kind: "delete", userId: admin.id, runId: null });
    expect(JSON.parse(rows[0].diff)).toEqual(deleteSnapshotDiff(read!));
    expect(await ledger(id)).toHaveLength(1);
  });

  it("refused (linked, merge survivor, saved since the read) writes no row", async () => {
    const linked = (await createTestEntity({ entityCode: "ne-rd0002" })).id;
    const desc = (await createTestDescription({ repositoryId: repoId, referenceCode: "RD-1" })).id;
    await db().insert(schema.descriptionEntities).values({ id: "de-rd-1", descriptionId: desc, entityId: linked, role: "creator", createdAt: 1 });
    expect(await post(entityPage, linked)).toMatchObject({ ok: false, error: "has_descriptions" });

    const survivor = (await createTestEntity({ entityCode: "ne-rd0003" })).id;
    await createTestEntity({ entityCode: "ne-rd0004", mergedInto: survivor });
    expect(await post(entityPage, survivor)).toMatchObject({ ok: false, error: "merge_survivor" });

    const saved = (await createTestEntity({ entityCode: "ne-rd0005" })).id;
    expect(await post(entityPage, saved, binding(`UPDATE entities SET updated_at = 99 WHERE id = '${saved}'`))).toMatchObject({ ok: false, error: "conflict" });
    expect(await entity(saved)).toBeDefined();

    for (const id of [linked, survivor, saved]) expect(await journalFor(id)).toEqual([]);
  });
});

describe("a place delete", () => {
  it("writes a delete row holding every field it had, beside the ledger row", async () => {
    const id = (await createTestPlace({ label: "Tunja", displayName: "Tunja", placeCode: "nl-rd0001" })).id;
    const read = await place(id);
    await post(placePage, id);
    expect(await place(id)).toBeUndefined();
    const rows = await journalFor(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ recordType: "place", kind: "delete", userId: admin.id, runId: null });
    expect(JSON.parse(rows[0].diff)).toEqual(deleteSnapshotDiff(read!));
    expect(await ledger(id)).toHaveLength(1);
  });

  it("refused (saved since the read) writes no row", async () => {
    const id = (await createTestPlace({ label: "Vélez", displayName: "Vélez", placeCode: "nl-rd0002" })).id;
    expect(await post(placePage, id, binding(`UPDATE places SET updated_at = 99 WHERE id = '${id}'`))).toMatchObject({ ok: false, error: "conflict" });
    expect(await place(id)).toBeDefined();
    expect(await journalFor(id)).toEqual([]);
  });
});

describe("a repository delete", () => {
  it("writes a delete row in the batch of the delete", async () => {
    const id = (await createTestRepository({ code: "RD2" })).id;
    const read = await repository(id);
    const res = await post(repositoryPage, id);
    expect(res).toBeInstanceOf(Response);
    expect(await repository(id)).toBeUndefined();
    const rows = await journalFor(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ recordType: "repository", kind: "delete", userId: admin.id, runId: null });
    expect(JSON.parse(rows[0].diff)).toEqual(deleteSnapshotDiff(read!));
  });

  it("with descriptions, or of the last repository, writes no row", async () => {
    const id = (await createTestRepository({ code: "RD3" })).id;
    await createTestDescription({ repositoryId: id, referenceCode: "RD3-1" });
    expect(await post(repositoryPage, id)).toMatchObject({ ok: false, error: "has_descriptions" });
    expect(await journalFor(id)).toEqual([]);

    await cleanDatabase();
    const u = await createTestUser({ isAdmin: true });
    admin = makeUserContext({ id: u.id, isAdmin: true });
    const last = (await createTestRepository({ code: "RD4" })).id;
    expect(await post(repositoryPage, last)).toMatchObject({ ok: false, error: "last_repository" });
    expect(await journalFor(last)).toEqual([]);
  });

  it("saved after the read is not deleted and leaves no row", async () => {
    const id = (await createTestRepository({ code: "RD5" })).id;
    const raced = drizzle(binding(`UPDATE repositories SET updated_at = 99 WHERE id = '${id}'`), { schema });
    expect(await deleteRepository(raced, { tenantId: A, repositoryId: id, userId: admin.id, now: 20 })).toEqual({ ok: false, reason: "changed" });
    expect(await repository(id)).toBeDefined();
    expect(await journalFor(id)).toEqual([]);
    expect(await post(repositoryPage, id, binding(`UPDATE repositories SET updated_at = 98 WHERE id = '${id}'`))).toMatchObject({ ok: false, error: "generic" });
    expect(await repository(id)).toBeDefined();
  });

  it("given a description after the read is not deleted and leaves no row", async () => {
    const id = (await createTestRepository({ code: "RD6" })).id;
    const raced = drizzle(
      binding(
        `INSERT INTO descriptions (id, tenant_id, repository_id, description_level, reference_code, title, legacy_ids, created_at, updated_at) VALUES ('late', '${A}', '${id}', 'fonds', 'RD6-1', 'Tarde', '[]', 1, 1)`,
      ),
      { schema },
    );
    expect(await deleteRepository(raced, { tenantId: A, repositoryId: id, userId: admin.id, now: 20 })).toEqual({ ok: false, reason: "changed" });
    expect(await repository(id)).toBeDefined();
    expect(await journalFor(id)).toEqual([]);
  });
});

// @version v0.10.0
