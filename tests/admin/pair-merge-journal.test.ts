/**
 * Tests — the pair merge's link moves, guarded and journalled from the stored row
 *
 * This suite pins, against the test D1, how the pair merge
 * (`rulePairMerge`, which the duplicates worklist and the pair page rule
 * through) moves and drops the loser's links:
 *
 *   - a collision drop runs only while the kept link and the dropped
 *     link both still hold the key read: a kept link removed after the
 *     plan, or a dropped link whose role changed, refuses the merge as
 *     changed since read, with nothing written;
 *   - a merge whose drops and relation repoints meet (the kept link of
 *     one drop is repointed by the merge itself) merges cleanly: the
 *     drop guards read the links as planned, before any repoint;
 *   - dropped links that name each other in a cycle, alone or with a
 *     link naming into the cycle, are dropped cleanly, their unlink rows
 *     holding each link as stored;
 *   - each moved link's `unlink` and `link` rows are read from the stored
 *     row at their point in the batch, so a note edited or a link
 *     reordered between the plan and the batch is in both rows, and the
 *     last row is the stored link.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq, sql } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, seedFederations, seedTenants, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { mergeWithEvidence } from "../helpers/merge-evidence";
import type { User } from "../../app/context";

const A = DEFAULT_TEST_TENANT_ID;
const db = () => drizzle(env.DB, { schema });

let admin: User;
let repoId: string;
let descId: string;

/** The real binding; `before` runs once, before the first batch. */
function binding(before: string): D1Database {
  let raced = false;
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          if (!raced) {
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

const merge = (type: "entity" | "place", survivor: string, loser: string, DB: D1Database = env.DB) =>
  mergeWithEvidence(drizzle(DB, { schema }), admin, makeTenantContext({ id: A }), type, survivor, loser, "same record");
const journalFor = (id: string) =>
  db().select().from(schema.changelog).where(eq(schema.changelog.recordId, id)).orderBy(sql`rowid`).all();
const allJournal = () => db().select().from(schema.changelog).all();
const entityLink = (id: string) => db().select().from(schema.descriptionEntities).where(eq(schema.descriptionEntities.id, id)).get();
const placeLink = (id: string) => db().select().from(schema.descriptionPlaces).where(eq(schema.descriptionPlaces.id, id)).get();

async function refusal(p: Promise<unknown>): Promise<number | null> {
  try {
    await p;
    return null;
  } catch (thrown) {
    if (thrown instanceof Response) return thrown.status;
    throw thrown;
  }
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
  repoId = (await createTestRepository({ tenantId: A, code: "PM" })).id;
  descId = (await createTestDescription({ tenantId: A, repositoryId: repoId, referenceCode: "PM-1" })).id;
});

describe("an entity pair merge", () => {
  let loser: string;
  let survivor: string;
  beforeEach(async () => {
    survivor = (await createTestEntity({ entityCode: "ne-pm0001", displayName: "Pedro" })).id;
    loser = (await createTestEntity({ entityCode: "ne-pm0002", displayName: "Pedro de Vargas" })).id;
    // The survivor's evidence is cited on another description, so no
    // link the merge drops or keeps is also the evidence.
    const evidence = (await createTestDescription({ tenantId: A, repositoryId: repoId, referenceCode: "PM-0" })).id;
    await db().insert(schema.descriptionEntities).values([
      { id: "s-ev", descriptionId: evidence, entityId: survivor, role: "creator", sequence: 0, createdAt: 1 },
      { id: "l1", descriptionId: descId, entityId: loser, role: "creator", sequence: 0, createdAt: 1 },
      { id: "l2", descriptionId: descId, entityId: loser, role: "witness", sequence: 1, createdAt: 1 },
      { id: "s1", descriptionId: descId, entityId: survivor, role: "witness", sequence: 2, createdAt: 1 },
    ]);
  });

  it("refuses, writing nothing, when the dropped link's role changed after the plan", async () => {
    expect(await refusal(merge("entity", survivor, loser, binding("UPDATE description_entities SET role = 'scribe' WHERE id = 'l2'")))).toBe(409);
    expect(await entityLink("l2")).toMatchObject({ entityId: loser, role: "scribe" });
    expect(await allJournal()).toEqual([]);
  });

  for (const [what, change, column, value] of [
    ["a note edited", "UPDATE description_entities SET role_note = 'de oficio' WHERE id = 'l1'", "roleNote", "de oficio"],
    ["a reorder", "UPDATE description_entities SET sequence = 7 WHERE id = 'l1'", "sequence", 7],
  ] as const) {
    it(`journals a moved link from the stored row after ${what} between the plan and the batch`, async () => {
      await merge("entity", survivor, loser, binding(change));
      const entries = (await journalFor(descId)).map((r) => ({ kind: r.kind, content: JSON.parse(r.diff) })).filter((e) => e.content.id === "l1");
      expect(entries.map((e) => [e.kind, e.content[column], e.content.entityId])).toEqual([
        ["unlink", value, loser],
        ["link", value, survivor],
      ]);
      expect(entries[1].content).toEqual(JSON.parse(JSON.stringify(await entityLink("l1"))));
    });
  }
});

describe("an entity pair merge whose drops and relation repoints meet", () => {
  // On one description the loser holds A (witness) and B (parent, naming
  // A); the survivor holds S (witness) and T (parent, naming A). A and B
  // collide with S and T; the merge repoints T to S and drops A and B.
  let loser: string;
  let survivor: string;
  beforeEach(async () => {
    survivor = (await createTestEntity({ entityCode: "ne-pm0011", displayName: "Juana" })).id;
    loser = (await createTestEntity({ entityCode: "ne-pm0012", displayName: "Juana de Vargas" })).id;
    const evidence = (await createTestDescription({ tenantId: A, repositoryId: repoId, referenceCode: "PM-0" })).id;
    await db().insert(schema.descriptionEntities).values([
      { id: "s-ev", descriptionId: evidence, entityId: survivor, role: "creator", sequence: 0, createdAt: 1 },
      { id: "A", descriptionId: descId, entityId: loser, role: "witness", sequence: 0, createdAt: 1 },
      { id: "S", descriptionId: descId, entityId: survivor, role: "witness", sequence: 1, createdAt: 1 },
    ]);
    await db().insert(schema.descriptionEntities).values([
      { id: "B", descriptionId: descId, entityId: loser, role: "parent" as any, relatedTo: "A", sequence: 2, createdAt: 1 },
      { id: "T", descriptionId: descId, entityId: survivor, role: "parent" as any, relatedTo: "A", sequence: 3, createdAt: 1 },
    ]);
  });

  it("merges cleanly: A and B are dropped and T names S", async () => {
    await merge("entity", survivor, loser);
    expect(await entityLink("A")).toBeUndefined();
    expect(await entityLink("B")).toBeUndefined();
    expect(await entityLink("T")).toMatchObject({ entityId: survivor, relatedTo: "S" });
    expect((await db().select().from(schema.entities).where(eq(schema.entities.id, loser)).get())!.mergedInto).toBe(survivor);
  });

  it("merges cleanly when the database returns A before B (A and S as child)", async () => {
    // The entity and role index then reads `child` (A) before `parent` (B).
    await env.DB.prepare("UPDATE description_entities SET role = 'child' WHERE id IN ('A', 'S')").run();
    await merge("entity", survivor, loser);
    expect(await entityLink("A")).toBeUndefined();
    expect(await entityLink("B")).toBeUndefined();
    expect(await entityLink("T")).toMatchObject({ entityId: survivor, relatedTo: "S" });
  });

  it("refuses with 409, writing nothing, when the kept link T is changed after the plan", async () => {
    expect(await refusal(merge("entity", survivor, loser, binding("UPDATE description_entities SET role = 'child' WHERE id = 'T'")))).toBe(409);
    expect(await entityLink("B")).toMatchObject({ entityId: loser, relatedTo: "A" });
    expect(await allJournal()).toEqual([]);
  });
});

describe("an entity pair merge whose dropped links name each other in a cycle", () => {
  // The loser's A (parent) names B and B (child) names A; the survivor's
  // S (parent, naming B) and T (child, naming A) hold their keys. Both are
  // dropped, and neither can go first while the other names it.
  let loser: string;
  let survivor: string;
  async function cycle(extra: () => Promise<void> = async () => {}, roles: [string, string] = ["parent", "child"]) {
    survivor = (await createTestEntity({ entityCode: "ne-pm0021", displayName: "Ana" })).id;
    loser = (await createTestEntity({ entityCode: "ne-pm0022", displayName: "Ana de Vargas" })).id;
    const evidence = (await createTestDescription({ tenantId: A, repositoryId: repoId, referenceCode: "PM-0" })).id;
    await db().insert(schema.descriptionEntities).values({ id: "s-ev", descriptionId: evidence, entityId: survivor, role: "creator", sequence: 0, createdAt: 1 });
    const link = (id: string, entityId: string, role: string, relatedTo: string | null, sequence: number) =>
      db().insert(schema.descriptionEntities).values({ id, descriptionId: descId, entityId, role: role as any, relatedTo, sequence, createdAt: 1 });
    await link("A", loser, roles[0], null, 0);
    await link("B", loser, roles[1], "A", 1);
    await env.DB.prepare("UPDATE description_entities SET related_to = 'B' WHERE id = 'A'").run();
    await link("S", survivor, roles[0], "B", 2);
    await link("T", survivor, roles[1], "A", 3);
    await extra();
  }

  for (const roles of [["parent", "child"], ["parent", "parent"]] as Array<[string, string]>) {
  it(`merges cleanly with the two in ${roles[0] === roles[1] ? "the same role" : "different roles"}, and the unlink rows hold each link as it was stored`, async () => {
    await cycle(undefined, roles);
    await merge("entity", survivor, loser);
    expect(await entityLink("A")).toBeUndefined();
    expect(await entityLink("B")).toBeUndefined();
    expect(await entityLink("S")).toMatchObject({ relatedTo: "T" });
    expect(await entityLink("T")).toMatchObject({ relatedTo: "S" });
    const unlinks = (await journalFor(descId)).filter((r) => r.kind === "unlink").map((r) => JSON.parse(r.diff));
    expect(unlinks.find((u) => u.id === "A")).toMatchObject({ entityId: loser, relatedTo: "B" });
    expect(unlinks.find((u) => u.id === "B")).toMatchObject({ entityId: loser, relatedTo: "A" });
  });
  }

  it("merges cleanly when a third dropped link names into the cycle", async () => {
    await cycle(async () => {
      await db().insert(schema.descriptionEntities).values([
        { id: "C", descriptionId: descId, entityId: loser, role: "witness", relatedTo: "A", sequence: 4, createdAt: 1 },
        { id: "U", descriptionId: descId, entityId: survivor, role: "witness", relatedTo: "A", sequence: 5, createdAt: 1 },
      ]);
    });
    await merge("entity", survivor, loser);
    for (const id of ["A", "B", "C"]) expect(await entityLink(id)).toBeUndefined();
    expect(await entityLink("U")).toMatchObject({ entityId: survivor, relatedTo: "S" });
  });
});

describe("a place pair merge", () => {
  it("refuses, writing nothing, when the kept link was removed after the plan", async () => {
    const survivor = (await createTestPlace({ placeCode: "nl-pm0001", label: "Tunja", displayName: "Tunja" })).id;
    const loser = (await createTestPlace({ placeCode: "nl-pm0002", label: "Hunza", displayName: "Hunza" })).id;
    await db().insert(schema.descriptionPlaces).values([
      { id: "p1", descriptionId: descId, placeId: loser, role: "created", createdAt: 1 },
      { id: "t1", descriptionId: descId, placeId: survivor, role: "created", createdAt: 1 },
    ]);
    expect(await refusal(merge("place", survivor, loser, binding("DELETE FROM description_places WHERE id = 't1'")))).toBe(409);
    expect(await placeLink("p1")).toMatchObject({ placeId: loser });
    expect(await allJournal()).toEqual([]);
  });
});

// @version v0.10.0
