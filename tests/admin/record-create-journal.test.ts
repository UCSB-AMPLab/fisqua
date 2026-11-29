/**
 * Tests — new descriptions and repositories write create rows
 *
 * This suite pins, against the test D1, that the new-description and
 * new-repository forms write a `create` row of the stewardship journal
 * in the batch that makes the record:
 *
 *   - the row's diff is the snapshot of the whole stored row
 *     (`createSnapshotDiff`), with `run_id` NULL;
 *   - a new description's parent count moves by one in the same batch,
 *     with no journal row for the parent (a structural write);
 *   - a code another record took between the form's check and its write
 *     writes neither the record nor a row, nor moves the parent.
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
import { action as newDescription } from "../../app/routes/_auth.admin.descriptions.new";
import { action as newRepository } from "../../app/routes/_auth.admin.repositories.new";
import { createSnapshotDiff } from "../../app/lib/stewardship.server";

const A = DEFAULT_TEST_TENANT_ID;
const db = () => drizzle(env.DB, { schema });

let admin: User;
let repoId: string;
let parentId: string;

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

async function post(action: (args: any) => Promise<unknown>, fields: Record<string, string>, DB: D1Database = env.DB): Promise<any> {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, admin);
  ctx.set(tenantContext, makeTenantContext({ id: A, multiRepositoryEnabled: true }));
  (ctx as any).cloudflare = { env: { ...env, DB } };
  try {
    return await action({
      request: new Request("http://neogranadina.fisqua.test/admin/new", {
        method: "POST",
        body: new URLSearchParams(fields),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }),
      context: ctx,
      params: {},
    });
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
}

/** The id at the end of a redirect's location. */
const createdId = (res: Response) => res.headers.get("Location")!.split("/").pop()!;

const journalFor = (id: string) =>
  db().select().from(schema.changelog).where(eq(schema.changelog.recordId, id)).orderBy(sql`rowid`).all();
const description = (id: string) => db().select().from(schema.descriptions).where(eq(schema.descriptions.id, id)).get();
const repository = (id: string) => db().select().from(schema.repositories).where(eq(schema.repositories.id, id)).get();

const descriptionForm = () => ({
  title: "Serie de prueba",
  descriptionLevel: "series",
  referenceCode: "RC-F-1",
  localIdentifier: "rc-1",
  repositoryId: repoId,
  parentId,
  dateExpression: "1700",
  extent: "1 legajo",
  scopeContent: "Contenido de prueba",
});

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDatabase();
  const u = await createTestUser({ isAdmin: true });
  admin = makeUserContext({ id: u.id, isAdmin: true });
  repoId = (await createTestRepository({ code: "RC" })).id;
  parentId = (await createTestDescription({ repositoryId: repoId, referenceCode: "RC-F", descriptionLevel: "fonds" })).id;
  await env.DB.prepare("UPDATE descriptions SET updated_at = 5 WHERE id = ?").bind(parentId).run();
});

describe("a new description", () => {
  it("writes the description and one create row of the whole stored row", async () => {
    const res = await post(newDescription, descriptionForm());
    expect(res).toBeInstanceOf(Response);
    const id = createdId(res);
    const stored = await description(id);
    const rows = await journalFor(id);
    expect(rows.map((r) => r.kind)).toEqual(["create"]);
    expect(rows[0]).toMatchObject({ recordType: "description", userId: admin.id, runId: null });
    expect(JSON.parse(rows[0].diff)).toEqual(createSnapshotDiff(stored!));
    expect(await journalFor(parentId)).toEqual([]);
    expect(await description(parentId)).toMatchObject({ childCount: 1 });
    expect((await description(parentId))!.updatedAt).toBeGreaterThan(5);
  });

  it("a reference code taken after the check writes neither description nor row, nor moves the parent", async () => {
    const res = await post(
      newDescription,
      descriptionForm(),
      binding(
        `INSERT INTO descriptions (id, tenant_id, repository_id, description_level, reference_code, title, legacy_ids, created_at, updated_at) VALUES ('taken', '${A}', '${repoId}', 'series', 'RC-F-1', 'Otra', '[]', 1, 1)`,
      ),
    );
    expect(res).toMatchObject({ ok: false, errors: { referenceCode: ["duplicate_ref"] } });
    expect(await db().select().from(schema.changelog).all()).toEqual([]);
    expect(await description(parentId)).toMatchObject({ childCount: 0, updatedAt: 5 });
  });
});

describe("a new repository", () => {
  it("writes the repository and one create row", async () => {
    const res = await post(newRepository, { code: "NR", name: "Archivo nuevo", countryCode: "COL" });
    expect(res).toBeInstanceOf(Response);
    const id = createdId(res);
    const rows = await journalFor(id);
    expect(rows.map((r) => r.kind)).toEqual(["create"]);
    expect(rows[0]).toMatchObject({ recordType: "repository", userId: admin.id, runId: null });
    expect(JSON.parse(rows[0].diff)).toEqual(createSnapshotDiff((await repository(id))!));
  });

  it("stamps its author, and the create row's snapshot has the stamps", async () => {
    const id = createdId(await post(newRepository, { code: "NA", name: "Archivo con autor", countryCode: "COL" }));
    expect(await repository(id)).toMatchObject({ createdBy: admin.id, updatedBy: admin.id });
    const diff = JSON.parse((await journalFor(id))[0].diff);
    expect(diff.createdBy).toEqual({ old: null, new: admin.id });
    expect(diff.updatedBy).toEqual({ old: null, new: admin.id });
  });

  it("a duplicate repository code writes no row", async () => {
    expect(await post(newRepository, { code: "RC", name: "Otro", countryCode: "COL" })).toMatchObject({ ok: false, error: "duplicate_code" });
    expect(await db().select().from(schema.changelog).all()).toEqual([]);
  });
});

// @version v0.10.0
