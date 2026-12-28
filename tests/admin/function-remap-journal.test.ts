/**
 * Tests — the entities a function-term merge or split remaps are journalled
 *
 * This suite pins, against the test D1, that a merge of a function term
 * in the vocabulary review, and a merge or split on the function's page,
 * write one `update` row of the stewardship journal for each entity
 * whose primary function they remap, in the
 * batch of the remap and under its own condition
 * (`composeEntityFunctionRemap`):
 *
 *   - each row's diff is `primaryFunctionId` from the old term to the new;
 *   - a merge on the function page writes one row per entity across
 *     statements of more than `ENTITIES_PER_STATEMENT` entities;
 *   - a split writes rows only for the entities it moves;
 *   - a remap refused because an entity changed after the read writes no
 *     entity row;
 *   - a rename moves versions and writes no entity row.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestEntity } from "../helpers/entities";
import { tenantContext, userContext, type User } from "../../app/context";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { action as vocabularyReview } from "../../app/routes/_auth.admin.decisions.vocabulary";
import { action as functionPage } from "../../app/routes/_auth.admin.vocabularies.functions.$id";
import { asShown } from "../helpers/vocabulary-shown";
import { ENTITIES_PER_STATEMENT } from "../../app/lib/entity-functions.server";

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

async function post(action: (args: any) => Promise<unknown>, params: Record<string, string>, given: Record<string, string>, DB: D1Database = env.DB): Promise<any> {
  // The state the page showed, read just now (`asShown`).
  const fields = action === functionPage ? await asShown(env.DB, "function-page", params.id, given) : given;
  const ctx = new RouterContextProvider();
  ctx.set(userContext, admin);
  ctx.set(tenantContext, makeTenantContext({ id: admin.tenantId }));
  (ctx as any).cloudflare = { env: { ...env, DB } };
  try {
    return await action({
      request: new Request("http://neogranadina.fisqua.test/admin/x", {
        method: "POST",
        body: new URLSearchParams(fields),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }),
      context: ctx,
      params,
    });
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
}

async function term(id: string, canonical: string, status = "approved") {
  await db().insert(schema.vocabularyTerms).values({
    id,
    federationId: DEFAULT_TEST_FEDERATION_ID,
    canonical,
    category: null,
    status: status as "approved",
    entityCount: 0,
    createdAt: 1,
    updatedAt: 1,
  });
}

/** `n` entities whose primary function is `termId`, inserted in one statement each batch of rows. */
async function onTerm(termId: string, n: number, prefix: string): Promise<string[]> {
  const ids: string[] = [];
  const rows = Array.from({ length: n }, (_, i) => {
    const id = `${prefix}-${i}`;
    ids.push(id);
    return `('${id}', '${DEFAULT_TEST_FEDERATION_ID}', 'ne-${prefix}${String(i).padStart(5, "0")}', 'Persona ${i}', 'Persona ${i}', 'person', '${termId}', '[]', '[]', 1, 1)`;
  });
  for (let i = 0; i < rows.length; i += 400) {
    await env.DB.prepare(
      `INSERT INTO entities (id, federation_id, entity_code, display_name, sort_name, entity_type, primary_function_id, name_variants, legacy_ids, created_at, updated_at) VALUES ${rows.slice(i, i + 400).join(", ")}`,
    ).run();
  }
  return ids;
}

const entityRows = () => db().select().from(schema.changelog).where(eq(schema.changelog.recordType, "entity")).all();

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDatabase();
  const u = await createTestUser({ isAdmin: true });
  admin = makeUserContext({ id: u.id, isAdmin: true });
  // The review merges a proposed term into an approved one; the function page merges either into an approved one.
  await term("src", "Notario", "proposed");
  await term("tgt", "Escribano");
});

describe("a function-term remap", () => {
  it("a term merge in the vocabulary review writes one update row per entity remapped", async () => {
    const ids = await onTerm("src", 3, "vr");
    await createTestEntity({ entityCode: "ne-vr-other" });
    await post(vocabularyReview, {}, { _action: "merge", sourceId: "src", targetId: "tgt", reason: "mismo oficio" });
    const rows = await entityRows();
    expect(rows.map((r) => r.recordId).sort()).toEqual([...ids].sort());
    for (const r of rows) {
      expect(r).toMatchObject({ kind: "update", userId: admin.id, runId: null, note: "mismo oficio" });
      expect(JSON.parse(r.diff)).toEqual({ primaryFunctionId: { old: "src", new: "tgt" } });
    }
  });

  it("a merge on the function page writes one row per entity across chunks", async () => {
    const ids = await onTerm("src", ENTITIES_PER_STATEMENT + 3, "fp");
    const res = await post(functionPage, { id: "src" }, { intent: "merge", targetId: "tgt", linkIds: JSON.stringify(ids) });
    expect(res).toBeInstanceOf(Response);
    const rows = await entityRows();
    expect(rows).toHaveLength(ids.length);
    expect(new Set(rows.map((r) => r.recordId))).toEqual(new Set(ids));
    expect(JSON.parse(rows[0].diff)).toEqual({ primaryFunctionId: { old: "src", new: "tgt" } });
    expect(rows[0].note).toBeNull();
  }, 300_000); // CI runners run this up to ten times slower than a workstation.

  it("a split on the function page writes one row per entity moved to the new term", async () => {
    const ids = await onTerm("src", 3, "sp");
    const res = await post(functionPage, { id: "src" }, { intent: "split", newName: "Notario de número", linkIds: JSON.stringify(ids.slice(0, 2)), statusAsRead: "proposed" });
    expect(res).toBeInstanceOf(Response);
    const newId = (res as Response).headers.get("Location")!.split("/").pop()!;
    const rows = await entityRows();
    expect(rows.map((r) => r.recordId).sort()).toEqual(ids.slice(0, 2).sort());
    for (const r of rows) expect(JSON.parse(r.diff)).toEqual({ primaryFunctionId: { old: "src", new: newId } });
  });

  it("a remap refused because an entity changed after the read writes no entity row", async () => {
    const ids = await onTerm("src", 2, "rf");
    await post(vocabularyReview, {}, { _action: "merge", sourceId: "src", targetId: "tgt" }, binding(`UPDATE entities SET updated_at = 99 WHERE id = '${ids[0]}'`));
    expect(await entityRows()).toEqual([]);
    expect((await db().select().from(schema.entities).where(eq(schema.entities.id, ids[1])).get())!.primaryFunctionId).toBe("src");
  });

  it("a rename moves versions and writes no entity row", async () => {
    const ids = await onTerm("src", 2, "rn");
    await post(functionPage, { id: "src" }, { intent: "save", canonical: "Notario público", category: "", status: "proposed", asRead: "{\"canonical\": \"Notario\", \"category\": null, \"status\": \"proposed\", \"notes\": null}" });
    expect((await db().select().from(schema.entities).where(eq(schema.entities.id, ids[0])).get())!.updatedAt).toBeGreaterThan(1);
    expect(await entityRows()).toEqual([]);
  });
});

// @version v0.12.0
