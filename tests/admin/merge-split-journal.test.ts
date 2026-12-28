/**
 * Tests — the merge and split workbenches journal their links and records
 *
 * This suite pins, against the test D1, that the entity and place merge
 * workbenches and the entity and place splits write the rows of the
 * stewardship journal for what they change, in the batch of the change:
 *
 *   - each link a merge moves is an `unlink` row with its content before
 *     and a `link` row with its content after, and each link it drops an
 *     `unlink` row, read from the stored row at that point of the batch;
 *   - a link both repointed (a relation side naming a dropped link) and
 *     moved reads as one chain: each `unlink` is the `link` before it,
 *     and the last `link` is the stored row;
 *   - the loser's pointer (and an entity's provenance line) and the
 *     survivor's folded names are `update` rows;
 *   - a repointed relation side whose row changed after the read (a
 *     reorder's sequence) is journalled from the stored row, as it was
 *     overwritten and as it is left;
 *   - a link moved off the loser before the batch refuses the merge as
 *     a conflict, and no row is written;
 *   - a merge whose kept link (the survivor's link that holds a dropped
 *     link's key) was removed after the read drops nothing and answers
 *     the conflict, so no relationship is lost; so does a merge whose
 *     dropped link no longer holds the key it was dropped for (its role
 *     changed after the read);
 *   - a place merge refuses a place saved since the read, as the entity
 *     merge does, and writes nothing;
 *   - a split journals each link it moves and the original's update,
 *     and an entity split counts the office the new record inherits;
 *   - a refused merge or split writes no row.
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
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { tenantContext, userContext, type User } from "../../app/context";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { withEvidence } from "../helpers/merge-evidence";
import { action as entityMergeAction } from "../../app/routes/_auth.admin.entities.$id.merge";
import { action as placeMerge } from "../../app/routes/_auth.admin.places.$id.merge";
import { action as entitySplit } from "../../app/routes/_auth.admin.entities.$id.split";
import { action as placeSplit } from "../../app/routes/_auth.admin.places.$id.split";

const entityMerge = withEvidence(entityMergeAction);
const A = DEFAULT_TEST_TENANT_ID;
const db = () => drizzle(env.DB, { schema });

let admin: User;
let descId: string;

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

async function post(action: (args: any) => Promise<unknown>, id: string, fields: Record<string, string>, DB: D1Database = env.DB): Promise<any> {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, admin);
  ctx.set(tenantContext, makeTenantContext({ id: A }));
  (ctx as any).cloudflare = { env: { ...env, DB } };
  try {
    return await action({
      request: new Request(`http://neogranadina.fisqua.test/admin/x/${id}`, {
        method: "POST",
        body: new URLSearchParams(fields),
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
const allJournal = () => db().select().from(schema.changelog).all();

async function entityLink(id: string, entityId: string, role: string, relatedTo: string | null = null, sequence = 0) {
  await db().insert(schema.descriptionEntities).values({ id, descriptionId: descId, entityId, role: role as any, relatedTo, sequence, createdAt: 1 });
}
async function placeLink(id: string, placeId: string, role: string) {
  await db().insert(schema.descriptionPlaces).values({ id, descriptionId: descId, placeId, role: role as any, createdAt: 1 });
}
const entityLinkRow = (id: string) => db().select().from(schema.descriptionEntities).where(eq(schema.descriptionEntities.id, id)).get();

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDatabase();
  const u = await createTestUser({ isAdmin: true });
  admin = makeUserContext({ id: u.id, isAdmin: true });
  const repoId = (await createTestRepository({ code: "MS" })).id;
  descId = (await createTestDescription({ repositoryId: repoId, referenceCode: "MS-1" })).id;
});

describe("an entity merge", () => {
  let loser: string;
  let survivor: string;
  beforeEach(async () => {
    survivor = (await createTestEntity({ entityCode: "ne-ms0001", displayName: "Pedro" })).id;
    loser = (await createTestEntity({ entityCode: "ne-ms0002", displayName: "Pedro de Vargas" })).id;
    await entityLink("l1", loser, "creator", null, 0);
    await entityLink("l2", loser, "witness", null, 1);
    await entityLink("s1", survivor, "witness", null, 2);
  });
  const form = (linkIds: string[]) => ({ reason: "same person", loserId: loser, survivorId: survivor, addVariants: "true", linkIds: JSON.stringify(linkIds) });

  it("journals each moved link as unlink then link, and each dropped link as unlink", async () => {
    await post(entityMerge, loser, form(["l1", "l2"]));
    const rows = (await journalFor(descId)).map((r) => [r.kind, JSON.parse(r.diff).id, JSON.parse(r.diff).entityId]);
    // The drop first; then the moves as one set, each link's unlink row before its link row.
    expect(rows).toEqual([
      ["unlink", "l2", loser],
      ["unlink", "l1", loser],
      ["link", "l1", survivor],
    ]);
    for (const r of await journalFor(descId)) expect(r).toMatchObject({ userId: admin.id, runId: null, recordType: "description" });
    expect(JSON.parse((await journalFor(descId))[2].diff)).toEqual(JSON.parse(JSON.stringify(await entityLinkRow("l1"))));
  });

  it("takes a selection of 150 links, past D1's limit on bound values in one statement", async () => {
    const more = Array.from({ length: 148 }, (_, i) => `many-${i}`);
    // Each in its own role, so none shares a key of the unique index with another.
    for (const [i, id] of more.entries()) await entityLink(id, loser, `role-${i}`, null, i + 2);
    const selected = ["l1", "l2", ...more];
    expect(await post(entityMerge, loser, form(selected))).toBeInstanceOf(Response);
    expect((await entityLinkRow("l1"))!.entityId).toBe(survivor);
    expect((await entityLinkRow("many-147"))!.entityId).toBe(survivor);
  });

  it("counts a link the form names twice once in the ledger", async () => {
    await post(entityMerge, loser, form(["l1", "l1"]));
    const [op] = await db().select().from(schema.authorityOperations).where(eq(schema.authorityOperations.sourceId, loser)).all();
    expect(JSON.parse(op.detail as string)).toMatchObject({ movedLinks: 1, leftBehind: 1 });
    expect((await journalFor(descId)).filter((r) => JSON.parse(r.diff).id === "l1").map((r) => r.kind)).toEqual(["unlink", "link"]);
  });

  it("writes update rows for loser and survivor", async () => {
    await post(entityMerge, loser, form(["l1"]));
    const [loserRow] = await journalFor(loser);
    expect(loserRow).toMatchObject({ kind: "update", recordType: "entity", note: "same person", runId: null });
    expect(JSON.parse(loserRow.diff)).toEqual({
      mergedInto: { old: null, new: survivor },
      sources: { old: null, new: expect.stringMatching(/^Merged into Pedro \(ne-ms0001\) on /) },
    });
    const [survivorRow] = await journalFor(survivor);
    expect(JSON.parse(survivorRow.diff)).toEqual({ nameVariants: { old: "[]", new: JSON.stringify(["Pedro de Vargas"]) } });
  });

  it("writes no survivor row when no names fold", async () => {
    await post(entityMerge, loser, { ...form(["l1"]), addVariants: "false" });
    expect(await journalFor(survivor)).toEqual([]);
    expect(await journalFor(loser)).toHaveLength(1);
  });

  it("a repointed relation side and the move of the same link read as one chain", async () => {
    // pc names l2, which the merge drops (s1 holds its key): pc is
    // repointed to s1 and then moves to the survivor in the same batch.
    await entityLink("pc", loser, "parent", "l2", 3);
    await post(entityMerge, loser, form(["l2", "pc"]));
    const entries = (await journalFor(descId)).map((r) => ({ kind: r.kind, content: JSON.parse(r.diff) })).filter((e) => e.content.id === "pc");
    const stored = await entityLinkRow("pc");
    expect(stored).toMatchObject({ entityId: survivor, relatedTo: "s1" });
    expect(entries.map((e) => e.kind)).toEqual(["unlink", "link", "unlink", "link"]);
    for (let i = 1; i < entries.length; i++) {
      if (entries[i].kind === "unlink") expect(entries[i].content).toEqual(entries[i - 1].content);
    }
    expect(entries.at(-1)!.content).toEqual(JSON.parse(JSON.stringify(stored)));
  });

  it("a repointed relation side changed since the read is journalled as it was overwritten", async () => {
    // pc, another entity's side, names l2, which the merge drops (s1
    // holds its key): pc is repointed to s1. Before the batch a reorder
    // moves pc's sequence.
    const other = (await createTestEntity({ entityCode: "ne-ms0005" })).id;
    await entityLink("pc", other, "parent", "l2", 3);
    await post(entityMerge, loser, form(["l2"]), binding("UPDATE description_entities SET sequence = 9 WHERE id = 'pc'"));
    const entries = (await journalFor(descId)).map((r) => ({ kind: r.kind, content: JSON.parse(r.diff) })).filter((e) => e.content.id === "pc");
    expect(entries.map((e) => [e.kind, e.content.sequence, e.content.relatedTo])).toEqual([
      ["unlink", 9, "l2"],
      ["link", 9, "s1"],
    ]);
    expect(entries.at(-1)!.content).toEqual(JSON.parse(JSON.stringify(await entityLinkRow("pc"))));
  });

  it("a link moved off the loser before the batch refuses the merge as a conflict, and writes no row", async () => {
    const other = (await createTestEntity({ entityCode: "ne-ms0003" })).id;
    const res = await post(entityMerge, loser, form(["l1", "l2"]), binding(`UPDATE description_entities SET entity_id = '${other}' WHERE id = 'l1'`));
    expect(res).toMatchObject({ ok: false, error: "conflict" });
    expect((await entityLinkRow("l1"))!.entityId).toBe(other);
    expect((await entityLinkRow("l2"))!.entityId).toBe(loser);
    expect(await allJournal()).toEqual([]);
  });

  it("a merge whose kept link was removed after the read drops nothing and returns the conflict", async () => {
    // The survivor's evidence is cited on another description, so the
    // kept link is not also the evidence.
    const evidence = await createTestDescription({ repositoryId: (await createTestRepository({ code: "MS0" })).id, referenceCode: "MS-0" });
    await db().insert(schema.descriptionEntities).values({ id: "s-ev", descriptionId: evidence.id, entityId: survivor, role: "creator", createdAt: 1 });
    const res = await post(entityMerge, loser, form(["l1", "l2"]), binding("DELETE FROM description_entities WHERE id = 's1'"));
    expect(res).toMatchObject({ ok: false, error: "conflict" });
    expect((await entityLinkRow("l2"))!.entityId).toBe(loser);
    expect((await entityLinkRow("l1"))!.entityId).toBe(loser);
    expect(await allJournal()).toEqual([]);
  });

  it("a merge whose dropped link changed role after the read drops nothing and returns the conflict", async () => {
    const res = await post(entityMerge, loser, form(["l1", "l2"]), binding("UPDATE description_entities SET role = 'scribe' WHERE id = 'l2'"));
    expect(res).toMatchObject({ ok: false, error: "conflict" });
    expect(await entityLinkRow("l2")).toMatchObject({ entityId: loser, role: "scribe" });
    expect(await allJournal()).toEqual([]);
  });

  it("a merge of an entity saved since the read writes no row", async () => {
    const res = await post(entityMerge, loser, form(["l1", "l2"]), binding(`UPDATE entities SET updated_at = 99 WHERE id = '${survivor}'`));
    expect(res).toMatchObject({ ok: false, error: "conflict" });
    expect(await allJournal()).toEqual([]);
  });
});

describe("an entity merge whose drops and relation repoints meet", () => {
  // The loser holds A (witness) and B (parent, naming A); the survivor S
  // (witness) and T (parent, naming A). The merge drops A and B and
  // repoints T to S.
  for (const order of [["A", "B"], ["B", "A"]]) {
  it(`merges cleanly with ${order.join(" before ")} in the form`, async () => {
    const survivor = (await createTestEntity({ entityCode: "ne-ms0021", displayName: "Juana" })).id;
    const loser = (await createTestEntity({ entityCode: "ne-ms0022", displayName: "Juana de Vargas" })).id;
    const evidence = await createTestDescription({ repositoryId: (await createTestRepository({ code: "MS9" })).id, referenceCode: "MS-0" });
    await db().insert(schema.descriptionEntities).values({ id: "s-ev", descriptionId: evidence.id, entityId: survivor, role: "creator", createdAt: 1 });
    await entityLink("A", loser, "witness", null, 0);
    await entityLink("S", survivor, "witness", null, 1);
    await entityLink("B", loser, "parent", "A", 2);
    await entityLink("T", survivor, "parent", "A", 3);
    const res = await post(entityMerge, loser, { reason: "same person", loserId: loser, survivorId: survivor, linkIds: JSON.stringify(order) });
    expect(res).toBeInstanceOf(Response);
    expect(await entityLinkRow("A")).toBeUndefined();
    expect(await entityLinkRow("B")).toBeUndefined();
    expect(await entityLinkRow("T")).toMatchObject({ entityId: survivor, relatedTo: "S" });
  });
  }
});

describe("an entity merge whose dropped links name each other in a cycle", () => {
  for (const roles of [["parent", "child"], ["parent", "parent"]] as Array<[string, string]>) {
  it(`merges cleanly with the two in ${roles[0] === roles[1] ? "the same role" : "different roles"}, and the unlink rows hold each link as it was stored`, async () => {
    const survivor = (await createTestEntity({ entityCode: "ne-ms0031", displayName: "Ana" })).id;
    const loser = (await createTestEntity({ entityCode: "ne-ms0032", displayName: "Ana de Vargas" })).id;
    const evidence = await createTestDescription({ repositoryId: (await createTestRepository({ code: "MS8" })).id, referenceCode: "MS-0" });
    await db().insert(schema.descriptionEntities).values({ id: "s-ev", descriptionId: evidence.id, entityId: survivor, role: "creator", createdAt: 1 });
    await entityLink("A", loser, roles[0], null, 0);
    await entityLink("B", loser, roles[1], "A", 1);
    await env.DB.prepare("UPDATE description_entities SET related_to = 'B' WHERE id = 'A'").run();
    await entityLink("S", survivor, roles[0], "B", 2);
    await entityLink("T", survivor, roles[1], "A", 3);
    const res = await post(entityMerge, loser, { reason: "same person", loserId: loser, survivorId: survivor, linkIds: JSON.stringify(["A", "B"]) });
    expect(res).toBeInstanceOf(Response);
    expect(await entityLinkRow("A")).toBeUndefined();
    expect(await entityLinkRow("B")).toBeUndefined();
    expect(await entityLinkRow("S")).toMatchObject({ relatedTo: "T" });
    const unlinks = (await journalFor(descId)).filter((r) => r.kind === "unlink").map((r) => JSON.parse(r.diff));
    expect(unlinks.find((u) => u.id === "A")).toMatchObject({ relatedTo: "B" });
    expect(unlinks.find((u) => u.id === "B")).toMatchObject({ relatedTo: "A" });
  });
  }
});

describe("a place merge", () => {
  let loser: string;
  let survivor: string;
  beforeEach(async () => {
    survivor = (await createTestPlace({ placeCode: "nl-ms0001", label: "Tunja", displayName: "Tunja" })).id;
    loser = (await createTestPlace({ placeCode: "nl-ms0002", label: "Hunza", displayName: "Hunza" })).id;
    await placeLink("p1", loser, "mentioned");
    await placeLink("p2", loser, "created");
    await placeLink("t2", survivor, "created");
  });
  const form = () => ({ reason: "same place", loserId: loser, survivorId: survivor, addVariants: "true", linkIds: JSON.stringify(["p1", "p2"]) });

  it("counts a link the form names twice once in the ledger", async () => {
    await post(placeMerge, loser, { ...form(), linkIds: JSON.stringify(["p1", "p1"]) });
    const [op] = await db().select().from(schema.authorityOperations).where(eq(schema.authorityOperations.sourceId, loser)).all();
    expect(JSON.parse(op.detail as string)).toMatchObject({ movedLinks: 1, leftBehind: 1 });
  });

  it("journals its links and records the same way", async () => {
    expect(await post(placeMerge, loser, form())).toBeInstanceOf(Response);
    const rows = (await journalFor(descId)).map((r) => [r.kind, JSON.parse(r.diff).id, JSON.parse(r.diff).placeId]);
    expect(rows).toEqual([
      ["unlink", "p2", loser],
      ["unlink", "p1", loser],
      ["link", "p1", survivor],
    ]);
    expect(JSON.parse((await journalFor(loser))[0].diff)).toEqual({ mergedInto: { old: null, new: survivor } });
    expect(JSON.parse((await journalFor(survivor))[0].diff)).toEqual({ nameVariants: { old: "[]", new: JSON.stringify(["Hunza"]) } });
  });

  it("whose kept link was removed after the read drops nothing and returns the conflict", async () => {
    const res = await post(placeMerge, loser, form(), binding("DELETE FROM description_places WHERE id = 't2'"));
    expect(res).toMatchObject({ ok: false, error: "conflict" });
    expect((await db().select().from(schema.descriptionPlaces).where(eq(schema.descriptionPlaces.id, "p2")).get())!.placeId).toBe(loser);
    expect(await allJournal()).toEqual([]);
  });

  it("whose dropped link changed role after the read drops nothing and returns the conflict", async () => {
    const res = await post(placeMerge, loser, form(), binding("UPDATE description_places SET role = 'sent_from' WHERE id = 'p2'"));
    expect(res).toMatchObject({ ok: false, error: "conflict" });
    expect(await db().select().from(schema.descriptionPlaces).where(eq(schema.descriptionPlaces.id, "p2")).get()).toMatchObject({ placeId: loser, role: "sent_from" });
    expect(await allJournal()).toEqual([]);
  });

  it("of a place saved since the read changes nothing and returns the conflict", async () => {
    const res = await post(placeMerge, loser, form(), binding(`UPDATE places SET updated_at = 99 WHERE id = '${survivor}'`));
    expect(res).toMatchObject({ ok: false, error: "conflict" });
    expect(await allJournal()).toEqual([]);
    expect((await db().select().from(schema.places).where(eq(schema.places.id, loser)).get())!.mergedInto).toBeNull();
    expect((await db().select().from(schema.descriptionPlaces).where(eq(schema.descriptionPlaces.id, "p1")).get())!.placeId).toBe(loser);
  });
});

describe("a split", () => {
  it("an entity split journals each moved link and the original's update", async () => {
    const original = (await createTestEntity({ entityCode: "ne-ms0010", displayName: "Two People" })).id;
    await entityLink("la", original, "creator");
    const res = await post(entitySplit, original, {
      reason: "two people",
      nameA: "First",
      nameB: "Second",
      choices: JSON.stringify({ datesOfExistence: "original", history: "original", wikidataId: "original", viafId: "original", dbeId: "original" }),
      linkIds: JSON.stringify(["la"]),
    });
    expect(res).toBeInstanceOf(Response);
    expect((await journalFor(descId)).map((r) => r.kind)).toEqual(["unlink", "link"]);
    const sibling = (await entityLinkRow("la"))!.entityId;
    expect(sibling).not.toBe(original);
    expect(JSON.parse((await journalFor(descId))[1].diff).entityId).toBe(sibling);
    const update = (await journalFor(original)).find((r) => r.kind === "update")!;
    expect(update).toMatchObject({ note: "two people", runId: null });
    const diff = JSON.parse(update.diff);
    expect(diff.displayName).toEqual({ old: "Two People", new: "First" });
    expect(Object.keys(diff)).not.toContain("updatedAt");
    expect(Object.keys(diff)).not.toContain("updatedBy");
  });

  it("an entity split counts the office the new record inherits", async () => {
    await env.DB.prepare("INSERT INTO vocabulary_terms (id, federation_id, canonical, status, entity_count, created_at, updated_at) VALUES ('t-office', ?, 'regidor', 'approved', 1, 1, 1)").bind(DEFAULT_TEST_FEDERATION_ID).run();
    const original = (await createTestEntity({ entityCode: "ne-ms0011", displayName: "Two Regidores" })).id;
    await env.DB.prepare("UPDATE entities SET primary_function = 'regidor', primary_function_id = 't-office' WHERE id = ?").bind(original).run();
    await entityLink("lb", original, "creator");
    const res = await post(entitySplit, original, {
      reason: "two people",
      nameA: "First",
      nameB: "Second",
      choices: JSON.stringify({ datesOfExistence: "original", history: "original", wikidataId: "original", viafId: "original", dbeId: "original" }),
      linkIds: JSON.stringify(["lb"]),
    });
    expect(res).toBeInstanceOf(Response);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM entities WHERE primary_function_id = 't-office'").first()).toEqual({ n: 2 });
    expect(await env.DB.prepare("SELECT entity_count AS n FROM vocabulary_terms WHERE id = 't-office'").first()).toEqual({ n: 2 });
  });

  it("a place split does the same", async () => {
    const original = (await createTestPlace({ placeCode: "nl-ms0010", label: "Two Places", displayName: "Two Places" })).id;
    await placeLink("pa", original, "mentioned");
    const res = await post(placeSplit, original, {
      reason: "two places",
      nameA: "North",
      nameB: "South",
      choices: JSON.stringify({ coordinates: "original", tgnId: "original", hgisId: "original", whgId: "original" }),
      linkIds: JSON.stringify(["pa"]),
    });
    expect(res).toBeInstanceOf(Response);
    expect((await journalFor(descId)).map((r) => r.kind)).toEqual(["unlink", "link"]);
    const diff = JSON.parse((await journalFor(original)).find((r) => r.kind === "update")!.diff);
    expect(diff.label).toEqual({ old: "Two Places", new: "North" });
  });

  it("an entity split and a place split take a selection of 150 links", async () => {
    const absent = Array.from({ length: 149 }, (_, i) => `many-${i}`);
    const original = (await createTestEntity({ entityCode: "ne-ms0041", displayName: "Two People" })).id;
    await entityLink("lx", original, "creator");
    for (const [i, id] of absent.entries()) await entityLink(id, original, `role-${i}`);
    expect(await post(entitySplit, original, {
      reason: "two people", nameA: "First", nameB: "Second",
      choices: JSON.stringify({ datesOfExistence: "original", history: "original", wikidataId: "original", viafId: "original", dbeId: "original" }),
      linkIds: JSON.stringify(["lx", ...absent]),
    })).toBeInstanceOf(Response);
    expect((await entityLinkRow("lx"))!.entityId).not.toBe(original);
    const place = (await createTestPlace({ placeCode: "nl-ms0041", label: "Two Places", displayName: "Two Places" })).id;
    await placeLink("px", place, "mentioned");
    const placeLinks = absent.map((id) => `p-${id}`);
    for (const [i, id] of placeLinks.entries()) await placeLink(id, place, `role-${i}`);
    expect(await post(placeSplit, place, {
      reason: "two places", nameA: "North", nameB: "South",
      choices: JSON.stringify({ coordinates: "original", tgnId: "original", hgisId: "original", whgId: "original" }),
      linkIds: JSON.stringify(["px", ...placeLinks]),
    })).toBeInstanceOf(Response);
    expect((await db().select().from(schema.descriptionPlaces).where(eq(schema.descriptionPlaces.id, "px")).get())!.placeId).not.toBe(place);
  });

  it("a refused split (the original saved since the read) writes no row", async () => {
    const original = (await createTestEntity({ entityCode: "ne-ms0011", displayName: "Two People" })).id;
    await entityLink("lb", original, "creator");
    const res = await post(
      entitySplit,
      original,
      {
        reason: "two people",
        nameA: "First",
        nameB: "Second",
        choices: JSON.stringify({ datesOfExistence: "original", history: "original", wikidataId: "original", viafId: "original", dbeId: "original" }),
        linkIds: JSON.stringify(["lb"]),
      },
      binding(`UPDATE entities SET updated_at = 99 WHERE id = '${original}'`),
    );
    expect(res).toMatchObject({ ok: false, error: "conflict" });
    expect(await allJournal()).toEqual([]);
  });
});

// @version v0.12.0
