/**
 * Tests — the app's entity and place creators stamp their author and
 * write a create row
 *
 * This suite pins, through the route actions against the test D1, that
 * each way a person makes an entity or a place in the app writes the
 * record with `createdBy` and `updatedBy` set to that person and one
 * `create` row in the journal: the new-entity form, the new-place form,
 * and the new sibling of an entity split and of a place split. A split
 * also stamps `updatedBy` on the original it changes. The accepted
 * proposal of a ruling is pinned in `tests/db/pending-decisions.test.ts`,
 * beside the create row it already writes.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { citedFields, placeFields, personFields, seedCitedDescription } from "../helpers/cited-description";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import { RouterContextProvider } from "react-router";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { tenantContext, userContext, type User } from "../../app/context";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import "../../app/routes/_auth.admin.entities.new";
import "../../app/routes/_auth.admin.places.new";
import "../../app/routes/_auth.admin.entities.$id.split";
import "../../app/routes/_auth.admin.places.$id.split";

const ORIGINAL = "33333333-0000-4000-8000-000000000001";

const db = () => drizzle(env.DB, { schema });

function buildContext(user: User): any {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: user.tenantId }));
  (ctx as any).cloudflare = { env };
  return ctx;
}

function form(fields: Record<string, string>): Request {
  return new Request("http://neogranadina.fisqua.test/admin/x", {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
}

const journalFor = (recordId: string) =>
  db().select().from(schema.changelog).where(eq(schema.changelog.recordId, recordId)).all();
const entity = (id: string) => db().select().from(schema.entities).where(eq(schema.entities.id, id)).get();
const place = (id: string) => db().select().from(schema.places).where(eq(schema.places.id, id)).get();
const splitTarget = async () =>
  (await db().select().from(schema.authorityOperations).where(eq(schema.authorityOperations.operation, "split")).get())!.targetId!;

let admin: User;

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDatabase();
  const user = await createTestUser({ isAdmin: true });
  admin = makeUserContext({ id: user.id, tenantId: DEFAULT_TEST_TENANT_ID, isAdmin: true });
  // Every new record cites a description (authority-minimum.ts).
  await seedCitedDescription();
});

describe("authority creators stamp their author and write a create row", () => {
  it("the new-entity form writes the entity with its author and one create row", async () => {
    const { action } = await import("../../app/routes/_auth.admin.entities.new");
    const res = (await action({
      request: form({ displayName: "Pedro Díaz", sortName: "Díaz, Pedro", entityType: "person", nameVariants: "[]", ...personFields("Díaz", "Pedro") }),
      context: buildContext(admin),
      params: {},
    } as any)) as Response;
    expect(res.status).toBe(302);
    const id = res.headers.get("Location")!.split("/").pop()!;
    expect(await entity(id)).toMatchObject({ createdBy: admin.id, updatedBy: admin.id });
    const rows = await journalFor(id);
    expect(rows.map((r) => r.kind)).toEqual(["create"]);
    expect(rows[0]).toMatchObject({ recordType: "entity", userId: admin.id, runId: null });
    expect(JSON.parse(rows[0].diff).createdBy).toEqual({ old: null, new: admin.id });
  });

  it("the new-place form writes the place with its author and one create row", async () => {
    const { action } = await import("../../app/routes/_auth.admin.places.new");
    const res = (await action({
      request: form({ label: "Honda", displayName: "Honda", nameVariants: "[]", ...placeFields("Honda") }),
      context: buildContext(admin),
      params: {},
    } as any)) as Response;
    expect(res.status).toBe(302);
    const id = res.headers.get("Location")!.split("/").pop()!;
    expect(await place(id)).toMatchObject({ createdBy: admin.id, updatedBy: admin.id });
    const rows = await journalFor(id);
    expect(rows.map((r) => r.kind)).toEqual(["create"]);
    expect(rows[0]).toMatchObject({ recordType: "place", userId: admin.id, runId: null });
  });

  it("a workspace with no code prefix is told so by the new-record forms and the split, and nothing is made", async () => {
    await env.DB.prepare("UPDATE federations SET entity_code_prefix = NULL, place_code_prefix = NULL").run();
    await env.DB.prepare("UPDATE tenants SET entity_code_prefix = NULL, place_code_prefix = NULL").run();
    await createTestEntity({ id: ORIGINAL, entityCode: "ne-ac0002", displayName: "Pedro Díaz" });
    const refused = { ok: false, error: "no_code_prefix" };
    const newEntity = await import("../../app/routes/_auth.admin.entities.new");
    expect(await newEntity.action({
      request: form({ displayName: "Ana Díaz", sortName: "Díaz, Ana", entityType: "person", nameVariants: "[]", ...personFields("Díaz", "Ana") }),
      context: buildContext(admin), params: {},
    } as any)).toEqual(refused);
    const newPlace = await import("../../app/routes/_auth.admin.places.new");
    expect(await newPlace.action({
      request: form({ label: "Honda", displayName: "Honda", nameVariants: "[]", ...placeFields("Honda") }),
      context: buildContext(admin), params: {},
    } as any)).toEqual(refused);
    const split = await import("../../app/routes/_auth.admin.entities.$id.split");
    expect(await split.action({
      request: form({
        _action: "split", reason: "two people", nameA: "Pedro Díaz", nameB: "Pedro Díaz el mozo",
        choices: JSON.stringify({ datesOfExistence: "original", history: "original", wikidataId: "original", viafId: "original", dbeId: "original" }), linkIds: "[]",
      }),
      context: buildContext(admin), params: { id: ORIGINAL },
    } as any)).toEqual(refused);
    expect(await db().select().from(schema.entities).all()).toHaveLength(1);
    expect(await db().select().from(schema.places).all()).toHaveLength(0);
  });

  it("an entity split writes the sibling with its author and one create row, and stamps the original", async () => {
    await createTestEntity({ id: ORIGINAL, entityCode: "ne-ac0002", displayName: "Pedro Díaz" });
    const { action } = await import("../../app/routes/_auth.admin.entities.$id.split");
    const res = (await action({
      request: form({
        _action: "split",
        reason: "two people",
        nameA: "Pedro Díaz",
        nameB: "Pedro Díaz el mozo",
        choices: JSON.stringify({ datesOfExistence: "original", history: "original", wikidataId: "original", viafId: "original", dbeId: "original" }),
        linkIds: "[]",
      }),
      context: buildContext(admin),
      params: { id: ORIGINAL },
    } as any)) as Response;
    expect(res.status).toBe(302);
    const siblingId = await splitTarget();
    expect(await entity(siblingId)).toMatchObject({ createdBy: admin.id, updatedBy: admin.id });
    expect((await journalFor(siblingId)).map((r) => r.kind)).toEqual(["create"]);
    expect((await entity(ORIGINAL))!.updatedBy).toBe(admin.id);
  });

  it("a place split does the same", async () => {
    await createTestPlace({ id: ORIGINAL, placeCode: "nl-ac0002", label: "Honda", displayName: "Honda" });
    const { action } = await import("../../app/routes/_auth.admin.places.$id.split");
    const res = (await action({
      request: form({
        _action: "split",
        reason: "two towns",
        nameA: "Honda",
        nameB: "Honda la vieja",
        choices: JSON.stringify({ coordinates: "original", tgnId: "original", hgisId: "original", whgId: "original" }),
        linkIds: "[]",
      }),
      context: buildContext(admin),
      params: { id: ORIGINAL },
    } as any)) as Response;
    expect(res.status).toBe(302);
    const siblingId = await splitTarget();
    expect(await place(siblingId)).toMatchObject({ createdBy: admin.id, updatedBy: admin.id });
    expect((await journalFor(siblingId)).map((r) => r.kind)).toEqual(["create"]);
    expect((await place(ORIGINAL))!.updatedBy).toBe(admin.id);
  });
});

// @version v0.12.0
