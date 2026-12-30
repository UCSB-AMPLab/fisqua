/**
 * Tests — links between related descriptions, the server module
 *
 * This suite pins, against workerd's D1, the writes and reads of
 * `app/lib/description-links.server.ts`:
 *
 *   - a link added from A to B is stored once, lower id first, with one
 *     `link` row in the journal against A whose content is the pair row;
 *   - the same pair added again, from either side, is refused as a
 *     duplicate and leaves one row; a link to the description itself is
 *     refused; a description of another workspace is not found, and
 *     nothing is written;
 *   - a link removed from B, though made on A, deletes the one row and
 *     writes one `unlink` row against B; removed again, it is not linked;
 *   - no link write moves either description's version;
 *   - each side reads the other; the search leaves out the description
 *     itself, those already linked and another workspace's;
 *   - two adds of the same pair from opposite sides, both read before
 *     either writes, leave one row and one duplicate refusal;
 *   - the unlink rows for a description's delete are one per pair it is
 *     on, against it.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq, sql } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, seedFederations, seedTenants, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as T2 } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import {
  addDescriptionLink,
  composeDescriptionLinkUnlinks,
  orderPair,
  readDescriptionLinks,
  removeDescriptionLink,
  searchLinkableDescriptions,
} from "../../app/lib/description-links.server";
import { linkDiff, unlinkDiff } from "../../app/lib/stewardship.server";

const db = () => drizzle(env.DB, { schema });
const NOW = 1_700_000_000_000;

let userId: string;
let A: string;
let B: string;
let C: string;
let OTHER: string;

const pairs = () => db().select().from(schema.descriptionLinks).all();
const journal = () => db().select().from(schema.changelog).orderBy(sql`rowid`).all();
const versions = async () =>
  (await db().select({ id: schema.descriptions.id, updatedAt: schema.descriptions.updatedAt }).from(schema.descriptions).all()).sort((x, y) => (x.id < y.id ? -1 : 1));

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDatabase();
  await seedFederations();
  await seedTenants();
  userId = (await createTestUser({ tenantId: T, isAdmin: true })).id;
  const repo = await createTestRepository({ tenantId: T, code: "repo-dl" });
  const repo2 = await createTestRepository({ tenantId: T2, code: "repo-dl2" });
  // Ids chosen so that A's is higher than B's: the stored pair swaps.
  A = (await createTestDescription({ id: "d-9", tenantId: T, repositoryId: repo.id, referenceCode: "co-x-1", title: "Expediente uno" })).id;
  B = (await createTestDescription({ id: "d-1", tenantId: T, repositoryId: repo.id, referenceCode: "co-x-2", title: "Expediente dos" })).id;
  C = (await createTestDescription({ id: "d-5", tenantId: T, repositoryId: repo.id, referenceCode: "co-x-3", title: "Expediente tres" })).id;
  OTHER = (await createTestDescription({ id: "d-7", tenantId: T2, repositoryId: repo2.id, referenceCode: "co-x-4", title: "Expediente ajeno" })).id;
});

const add = (fromId: string, toId: string, tenantId = T) => addDescriptionLink(db(), { tenantId, fromId, toId, userId, now: NOW });

describe("orderPair", () => {
  it("puts the lower id first", () => {
    expect(orderPair("b", "a")).toEqual(["a", "b"]);
    expect(orderPair("a", "b")).toEqual(["a", "b"]);
  });
});

describe("addDescriptionLink", () => {
  it("stores the pair lower id first and journals one link row against the description edited", async () => {
    const out = await add(A, B);
    expect(out.ok).toBe(true);
    const [row] = await pairs();
    expect(row).toMatchObject({ tenantId: T, descriptionAId: B, descriptionBId: A, createdBy: userId, createdAt: NOW });
    if (out.ok) expect(out.linkId).toBe(row.id);
    const rows = await journal();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "link", recordType: "description", recordId: A, userId, runId: null, createdAt: NOW });
    expect(JSON.parse(rows[0].diff)).toEqual(linkDiff(row));
  });

  it("refuses the same pair from the other side as a duplicate, and leaves one row", async () => {
    await add(A, B);
    expect(await add(B, A)).toEqual({ ok: false, error: "duplicate" });
    expect(await add(A, B)).toEqual({ ok: false, error: "duplicate" });
    expect(await pairs()).toHaveLength(1);
    expect(await journal()).toHaveLength(1);
  });

  it("refuses a link from a description to itself", async () => {
    expect(await add(A, A)).toEqual({ ok: false, error: "self" });
    expect(await pairs()).toEqual([]);
  });

  it("does not find a description of another workspace, or one missing, and writes nothing", async () => {
    expect(await add(A, OTHER)).toEqual({ ok: false, error: "not_found" });
    expect(await add(OTHER, A)).toEqual({ ok: false, error: "not_found" });
    expect(await add(A, "no-such")).toEqual({ ok: false, error: "not_found" });
    expect(await add(OTHER, A, T2)).toEqual({ ok: false, error: "not_found" });
    expect(await pairs()).toEqual([]);
    expect(await journal()).toEqual([]);
  });

  it("does not find a description deleted between the read and the write", async () => {
    const { racingDb } = await import("../helpers/racing-d1");
    const raced = drizzle(racingDb(async () => void (await env.DB.prepare("DELETE FROM descriptions WHERE id = ?").bind(B).run())), { schema });
    expect(await addDescriptionLink(raced, { tenantId: T, fromId: A, toId: B, userId, now: NOW })).toEqual({ ok: false, error: "not_found" });
    expect(await pairs()).toEqual([]);
    expect(await journal()).toEqual([]);
  });

  it("moves neither description's version", async () => {
    const before = await versions();
    await add(A, B);
    const [row] = await pairs();
    await removeDescriptionLink(db(), { tenantId: T, fromId: B, linkId: row.id, userId, now: NOW });
    expect(await versions()).toEqual(before);
  });

  it("two adds of the same pair from opposite sides leave one row and one duplicate refusal", async () => {
    const results = await Promise.all([add(A, B), add(B, A)]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([{ ok: false, error: "duplicate" }]);
    expect(await pairs()).toHaveLength(1);
    expect(await journal()).toHaveLength(1);
  });
});

describe("removeDescriptionLink", () => {
  it("removes from B a link made on A: the one row goes, one unlink row against B", async () => {
    await add(A, B);
    const [row] = await pairs();
    expect(await removeDescriptionLink(db(), { tenantId: T, fromId: B, linkId: row.id, userId, now: NOW + 1 })).toEqual({ ok: true });
    expect(await pairs()).toEqual([]);
    const rows = await journal();
    expect(rows.map((r) => [r.kind, r.recordId])).toEqual([
      ["link", A],
      ["unlink", B],
    ]);
    expect(JSON.parse(rows[1].diff)).toEqual(unlinkDiff(row));
    expect(rows[1].createdAt).toBe(NOW + 1);
  });

  it("refuses a second removal, a link the description is not on, and another workspace's", async () => {
    await add(A, B);
    const [row] = await pairs();
    expect(await removeDescriptionLink(db(), { tenantId: T, fromId: C, linkId: row.id, userId, now: NOW })).toEqual({ ok: false, error: "not_linked" });
    expect(await removeDescriptionLink(db(), { tenantId: T2, fromId: A, linkId: row.id, userId, now: NOW })).toEqual({ ok: false, error: "not_linked" });
    expect(await removeDescriptionLink(db(), { tenantId: T, fromId: A, linkId: row.id, userId, now: NOW })).toEqual({ ok: true });
    expect(await removeDescriptionLink(db(), { tenantId: T, fromId: A, linkId: row.id, userId, now: NOW })).toEqual({ ok: false, error: "not_linked" });
    expect((await journal()).map((r) => r.kind)).toEqual(["link", "unlink"]);
  });
});

describe("reads", () => {
  it("each side reads the other, sorted by reference code", async () => {
    await add(A, B);
    await add(C, A);
    const fromA = await readDescriptionLinks(db(), T, A);
    expect(fromA.map((l) => [l.id, l.referenceCode, l.title])).toEqual([
      [B, "co-x-2", "Expediente dos"],
      [C, "co-x-3", "Expediente tres"],
    ]);
    const fromB = await readDescriptionLinks(db(), T, B);
    expect(fromB.map((l) => l.id)).toEqual([A]);
    expect(fromB[0].linkId).toBe(fromA[0].linkId);
    expect(await readDescriptionLinks(db(), T2, A)).toEqual([]);
  });

  it("the search leaves out the description itself, those already linked, and another workspace's", async () => {
    await add(A, B);
    const found = await searchLinkableDescriptions(db(), T, A, "Expediente");
    expect(found.map((d) => d.id)).toEqual([C]);
    expect(found[0]).toEqual({ id: C, referenceCode: "co-x-3", title: "Expediente tres", descriptionLevel: "fonds" });
    expect((await searchLinkableDescriptions(db(), T, C, "co-x")).map((d) => d.id).sort()).toEqual([A, B].sort());
    expect(await searchLinkableDescriptions(db(), T, A, "E")).toEqual([]);
  });

  it("the search answers at most 20", async () => {
    const repo = (await db().select().from(schema.repositories).where(eq(schema.repositories.code, "repo-dl")).get())!;
    for (let i = 0; i < 25; i += 1) await createTestDescription({ tenantId: T, repositoryId: repo.id, referenceCode: `co-z-${i}`, title: "Carta" });
    expect(await searchLinkableDescriptions(db(), T, A, "Carta")).toHaveLength(20);
  });
});

describe("composeDescriptionLinkUnlinks", () => {
  it("writes one unlink row per pair the description is on, against it", async () => {
    await add(A, B);
    await add(C, A);
    await add(B, C);
    const before = await pairs();
    await db().batch([composeDescriptionLinkUnlinks(db(), { descriptionId: A, tenantId: T }, { userId, now: NOW + 5 })]);
    const rows = (await journal()).filter((r) => r.kind === "unlink");
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r).toMatchObject({ recordType: "description", recordId: A, userId, createdAt: NOW + 5, runId: null });
    const onA = before.filter((p) => p.descriptionAId === A || p.descriptionBId === A).map((p) => unlinkDiff(p));
    expect(rows.map((r) => JSON.parse(r.diff)).sort((x, y) => (x.id < y.id ? -1 : 1))).toEqual(onA.sort((x, y) => ((x.id as string) < (y.id as string) ? -1 : 1)));
    expect(new Set(rows.map((r) => r.id)).size).toBe(2);
  });
});

// @version v0.12.0
