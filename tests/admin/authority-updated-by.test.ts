/**
 * Tests — the app's entity and place updates stamp who made them
 *
 * This suite pins, through the route actions and the pair merge against
 * the test D1, the stamping rule for `updated_by` on entities and places
 * (migration 0137): every update made for a person's act on a record
 * sets it to that person, and a version move caused by a write to
 * another record leaves it as it was. Pinned here:
 *
 *   - an entity save and a place save stamp the editor, and the journal
 *     row of the save leaves `updatedBy` out of its diff, since the stamp
 *     is attribution, not content;
 *   - a merge from the entity or place record page, and a pair merge from
 *     the decisions surface, stamp survivor and loser;
 *   - a function-term merge stamps the entities it reassigns;
 *   - a function-term rename moves its entities' versions and leaves
 *     their `updated_by` as it was.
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
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { tenantContext, userContext, type User } from "../../app/context";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { mergeWithEvidence, withEvidence } from "../helpers/merge-evidence";
import { action as entityAction } from "../../app/routes/_auth.admin.entities.$id";
import { action as placeAction } from "../../app/routes/_auth.admin.places.$id";
import { action as entityMergeAction } from "../../app/routes/_auth.admin.entities.$id.merge";
import { action as placeMerge } from "../../app/routes/_auth.admin.places.$id.merge";
import { action as termAction } from "../../app/routes/_auth.admin.vocabularies.functions.$id";

const entityMerge = withEvidence(entityMergeAction);
const db = () => drizzle(env.DB, { schema });
const S = "44444444-0000-4000-8000-000000000001";
const L = "44444444-0000-4000-8000-000000000002";

let admin: User;
let previous: string;

function context(): any {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, admin);
  ctx.set(tenantContext, makeTenantContext({ id: DEFAULT_TEST_TENANT_ID }));
  (ctx as any).cloudflare = { env };
  return ctx;
}

async function post(action: (args: any) => Promise<unknown>, id: string, fields: Record<string, string>) {
  try {
    return await action({
      request: new Request("http://neogranadina.fisqua.test/admin/x", {
        method: "POST",
        body: new URLSearchParams(fields),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      }),
      context: context(),
      params: { id },
    });
  } catch (thrown) {
    if (thrown instanceof Response) return thrown;
    throw thrown;
  }
}

const entity = async (id: string) => (await db().select().from(schema.entities).where(eq(schema.entities.id, id)).get())!;
const place = async (id: string) => (await db().select().from(schema.places).where(eq(schema.places.id, id)).get())!;
const journalFor = (id: string) => db().select().from(schema.changelog).where(eq(schema.changelog.recordId, id)).orderBy(sql`rowid`).all();

async function seedTerm(id: string, canonical: string) {
  await db().insert(schema.vocabularyTerms).values({
    id, federationId: DEFAULT_TEST_FEDERATION_ID, canonical, status: "approved", entityCount: 0, createdAt: 1, updatedAt: 1,
  });
}

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDatabase();
  const u = await createTestUser({ isAdmin: true });
  admin = makeUserContext({ id: u.id, tenantId: DEFAULT_TEST_TENANT_ID, isAdmin: true });
  previous = (await createTestUser({ email: "previous-editor@example.test" })).id;
});

describe("updated_by on the app's entity and place updates", () => {
  it("an entity save stamps updated_by with the editor, and the diff leaves it out", async () => {
    const e = await createTestEntity({ id: S, entityCode: "ne-ub0001", displayName: "Pedro Díaz" });
    const res = await post(entityAction, e.id, {
      _action: "update", displayName: "Pedro Díaz de Rojas", sortName: "Díaz de Rojas, Pedro", entityType: "person", nameVariants: "[]",
      _updatedAt: String((await entity(e.id)).updatedAt),
    });
    expect(res).toMatchObject({ ok: true });
    expect((await entity(e.id)).updatedBy).toBe(admin.id);
    const rows = await journalFor(e.id);
    expect(rows).toHaveLength(1);
    expect(Object.keys(JSON.parse(rows[0].diff))).toContain("displayName");
    expect(Object.keys(JSON.parse(rows[0].diff))).not.toContain("updatedBy");
  });

  it("a place save stamps updated_by", async () => {
    const p = await createTestPlace({ id: S, placeCode: "nl-ub0001", label: "Honda", displayName: "Honda" });
    const res = await post(placeAction, p.id, {
      _action: "update", label: "Honda", displayName: "Villa de Honda", _updatedAt: String((await place(p.id)).updatedAt),
    });
    expect(res).toMatchObject({ ok: true });
    expect((await place(p.id)).updatedBy).toBe(admin.id);
    const rows = await journalFor(p.id);
    expect(Object.keys(JSON.parse(rows[0].diff))).not.toContain("updatedBy");
  });

  it("an entity merge from the record page stamps survivor and loser", async () => {
    await createTestEntity({ id: S, entityCode: "ne-ub0001", displayName: "Pedro Díaz" });
    await createTestEntity({ id: L, entityCode: "ne-ub0002", displayName: "Pedro Dias" });
    const res = (await post(entityMerge, L, { reason: "same person", loserId: L, survivorId: S, linkIds: "[]" })) as Response;
    expect(res.status).toBe(302);
    expect((await entity(L)).mergedInto).toBe(S);
    expect([(await entity(S)).updatedBy, (await entity(L)).updatedBy]).toEqual([admin.id, admin.id]);
  });

  it("a place merge from the record page stamps survivor and loser", async () => {
    await createTestPlace({ id: S, placeCode: "nl-ub0001", label: "Honda" });
    await createTestPlace({ id: L, placeCode: "nl-ub0002", label: "Onda" });
    const res = (await post(placeMerge, L, { reason: "same place", loserId: L, survivorId: S, linkIds: "[]" })) as Response;
    expect(res.status).toBe(302);
    expect((await place(L)).mergedInto).toBe(S);
    expect([(await place(S)).updatedBy, (await place(L)).updatedBy]).toEqual([admin.id, admin.id]);
  });

  it("a pair merge from the decisions page stamps survivor and loser", async () => {
    await createTestEntity({ id: S, entityCode: "ne-ub0001", displayName: "Pedro Díaz" });
    await createTestEntity({ id: L, entityCode: "ne-ub0002", displayName: "Pedro Dias" });
    await mergeWithEvidence(db(), admin, makeTenantContext({ id: DEFAULT_TEST_TENANT_ID }), "entity", S, L, "same person");
    expect([(await entity(S)).updatedBy, (await entity(L)).updatedBy]).toEqual([admin.id, admin.id]);
    // A pair of places of their own ids: the entity pair's ruling holds its key.
    const [PS, PL] = ["44444444-0000-4000-8000-000000000003", "44444444-0000-4000-8000-000000000004"];
    await createTestPlace({ id: PS, placeCode: "nl-ub0001", label: "Honda" });
    await createTestPlace({ id: PL, placeCode: "nl-ub0002", label: "Onda" });
    await mergeWithEvidence(db(), admin, makeTenantContext({ id: DEFAULT_TEST_TENANT_ID }), "place", PS, PL, "same place");
    expect([(await place(PS)).updatedBy, (await place(PL)).updatedBy]).toEqual([admin.id, admin.id]);
  });

  it("a function-term merge stamps the entities it remaps", async () => {
    await seedTerm("term-src", "Notario");
    await seedTerm("term-tgt", "Escribano");
    await createTestEntity({ id: S, entityCode: "ne-ub0001" });
    await db().update(schema.entities).set({ primaryFunctionId: "term-src", updatedBy: previous }).where(eq(schema.entities.id, S));
    const res = (await post(termAction, "term-src", { intent: "merge", targetId: "term-tgt", linkIds: JSON.stringify([S]), statusAsRead: "approved", targetStatusAsRead: "approved" })) as Response;
    expect(res.status).toBe(302);
    expect(await entity(S)).toMatchObject({ primaryFunctionId: "term-tgt", updatedBy: admin.id });
  });

  it("a function-term rename moves versions and leaves updated_by as it was", async () => {
    await seedTerm("term-src", "Notario");
    await createTestEntity({ id: S, entityCode: "ne-ub0001" });
    await db().update(schema.entities).set({ primaryFunctionId: "term-src", updatedBy: previous, updatedAt: 5 }).where(eq(schema.entities.id, S));
    await post(termAction, "term-src", { intent: "save", canonical: "Notario público", status: "approved", asRead: "{\"canonical\": \"Notario\", \"category\": null, \"status\": \"approved\", \"notes\": null}" });
    expect((await db().select().from(schema.vocabularyTerms).where(eq(schema.vocabularyTerms.id, "term-src")).get())!.canonical).toBe("Notario público");
    const e = await entity(S);
    expect(e.updatedAt).toBeGreaterThan(5);
    expect(e.updatedBy).toBe(previous);
  });
});

// @version v0.12.0
