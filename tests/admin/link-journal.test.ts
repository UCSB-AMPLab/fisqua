/**
 * Tests — every hand-made link change leaves a journal row
 *
 * This suite pins, through the description, entity and place page
 * actions against the test D1, that a link made, edited, reordered or
 * removed by hand writes its `link` or `unlink` row in the journal, in
 * the batch of the write, with the content of the stored junction row
 * (`linkDiff`/`unlinkDiff` of a `select()` row), `record_type`
 * `description`, `record_id` the link's description and `run_id` NULL.
 * It pins as well that a write the database refuses writes no row: a
 * role the federation's list does not approve, a duplicate of an
 * existing link, a link a ruling ignores as a duplicate. The evidence
 * link of a ruling carries the decision's id; the ruling's own path is
 * pinned in `tests/db/pending-decisions.test.ts`. A reorder whose first
 * link moved after the read moves neither link and writes no row.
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
import {
  applyMigrations,
  cleanDatabase,
  seedFederations,
  seedTenants,
  DEFAULT_TEST_TENANT_ID,
  DEFAULT_TEST_FEDERATION_ID,
} from "../helpers/db";
import { roleSetRows, seedRoleLists } from "../helpers/vocabulary";
import { NEOGRANADINA_ROLES } from "../../scripts/data/vocabularies/neogranadina-roles";
import { createTestUser } from "../helpers/auth";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { tenantContext, userContext, type User } from "../../app/context";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { action as descriptionAction } from "../../app/routes/_auth.admin.descriptions.$id";
import { action as entityAction } from "../../app/routes/_auth.admin.entities.$id";
import { action as placeAction } from "../../app/routes/_auth.admin.places.$id";
import { linkDiff, unlinkDiff } from "../../app/lib/stewardship.server";
import { entityLinkInsertOrFail, placeLinkInsertOrFail } from "../../app/lib/link-roles.server";
import { swapEntityLinkSequences } from "../../app/lib/link-writes.server";

const A = DEFAULT_TEST_TENANT_ID;

const db = () => drizzle(env.DB, { schema });

let user: User;

function context(): any {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: A }));
  (ctx as any).cloudflare = { env };
  return ctx;
}

async function post(action: (args: any) => Promise<unknown>, id: string, fields: Record<string, string>): Promise<any> {
  const form = new FormData();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  return action({
    request: new Request("http://neogranadina.fisqua.test/admin/x", { method: "POST", body: form }),
    context: context(),
    params: { id },
  }).catch((thrown) => thrown);
}

/** A description's journal rows in the order they were written. */
const journalFor = (descriptionId: string) =>
  db().select().from(schema.changelog).where(eq(schema.changelog.recordId, descriptionId)).orderBy(sql`rowid`).all();
const entityLinks = (descriptionId: string) =>
  db().select().from(schema.descriptionEntities).where(eq(schema.descriptionEntities.descriptionId, descriptionId)).all();
const placeLinks = (descriptionId: string) =>
  db().select().from(schema.descriptionPlaces).where(eq(schema.descriptionPlaces.descriptionId, descriptionId)).all();

let world: { descId: string; entityId: string; placeId: string };

beforeAll(async () => {
  await applyMigrations();
});

beforeEach(async () => {
  await cleanDatabase();
  await seedFederations();
  await seedTenants();
  await seedRoleLists(DEFAULT_TEST_FEDERATION_ID, roleSetRows(NEOGRANADINA_ROLES));
  const row = await createTestUser({ tenantId: A, isAdmin: true });
  user = makeUserContext({ id: row.id, tenantId: A, isAdmin: true });
  const entity = await createTestEntity({ entityCode: "ne-lj0001" });
  const place = await createTestPlace({ placeCode: "nl-lj0001" });
  const repo = await createTestRepository({ tenantId: A, code: "repo-lj" });
  const desc = await createTestDescription({ tenantId: A, repositoryId: repo.id });
  world = { descId: desc.id, entityId: entity.id, placeId: place.id };
});

describe("new links are journalled", () => {
  const linkForm = () => ({ _action: "link_entity", descriptionId: world.descId, entityId: world.entityId, role: "creator", sequence: "0", function: "Alcalde" });

  it("link_entity on the description page writes one link row with the new link's content", async () => {
    expect(await post(descriptionAction, world.descId, linkForm())).toMatchObject({ ok: true });
    const [link] = await entityLinks(world.descId);
    const rows = await journalFor(world.descId);
    expect(rows.map((r) => r.kind)).toEqual(["link"]);
    expect(rows[0]).toMatchObject({ recordType: "description", userId: user.id, runId: null, decisionId: null, createdAt: link.createdAt });
    expect(JSON.parse(rows[0].diff)).toEqual(linkDiff(link));
  });

  it("link_place on the description page writes one link row", async () => {
    expect(
      await post(descriptionAction, world.descId, { _action: "link_place", descriptionId: world.descId, placeId: world.placeId, role: "mentioned" }),
    ).toMatchObject({ ok: true });
    const [link] = await placeLinks(world.descId);
    const rows = await journalFor(world.descId);
    expect(rows.map((r) => r.kind)).toEqual(["link"]);
    expect(rows[0]).toMatchObject({ recordType: "description", userId: user.id, runId: null });
    expect(JSON.parse(rows[0].diff)).toEqual(linkDiff(link));
  });

  it("link_description on the entity page and on the place page write one link row each", async () => {
    expect(await post(entityAction, world.entityId, { _action: "link_description", descriptionId: world.descId, role: "creator" })).toMatchObject({ ok: true });
    expect(await post(placeAction, world.placeId, { _action: "link_description", descriptionId: world.descId, role: "mentioned" })).toMatchObject({ ok: true });
    const [entityLink] = await entityLinks(world.descId);
    const [placeLink] = await placeLinks(world.descId);
    const rows = await journalFor(world.descId);
    expect(rows.map((r) => r.kind)).toEqual(["link", "link"]);
    expect(rows.map((r) => JSON.parse(r.diff)).sort((a, b) => (a.id < b.id ? -1 : 1))).toEqual(
      [linkDiff(entityLink), linkDiff(placeLink)].sort((a, b) => ((a.id as string) < (b.id as string) ? -1 : 1)),
    );
    for (const r of rows) expect(r).toMatchObject({ userId: user.id, runId: null, recordType: "description" });
  });

  it("a role the federation does not approve writes neither link nor row", async () => {
    expect(await post(descriptionAction, world.descId, { ...linkForm(), role: "unknown-role" })).toMatchObject({ ok: false });
    expect(await post(entityAction, world.entityId, { _action: "link_description", descriptionId: world.descId, role: "unknown-role" })).toMatchObject({ ok: false });
    expect(await post(placeAction, world.placeId, { _action: "link_description", descriptionId: world.descId, role: "unknown-role" })).toMatchObject({ ok: false });
    expect(await entityLinks(world.descId)).toEqual([]);
    expect(await placeLinks(world.descId)).toEqual([]);
    expect(await journalFor(world.descId)).toEqual([]);
  });

  it("a duplicate link is refused and writes no row", async () => {
    await post(descriptionAction, world.descId, linkForm());
    expect(await post(descriptionAction, world.descId, linkForm())).toMatchObject({ ok: false, error: "duplicate_link" });
    expect((await journalFor(world.descId)).filter((r) => r.kind === "link")).toHaveLength(1);
  });

  it("a decision's evidence link writes a link row citing the decision, and none for a duplicate it ignores", async () => {
    const journal = { userId: user.id, now: 7000, decisionId: "d-lj-1" };
    const entityRow = { id: crypto.randomUUID(), descriptionId: world.descId, entityId: world.entityId, role: "creator", createdAt: 7000 };
    const placeRow = { id: crypto.randomUUID(), descriptionId: world.descId, placeId: world.placeId, role: "mentioned", createdAt: 7000 };
    await db().batch([
      ...entityLinkInsertOrFail(db(), DEFAULT_TEST_FEDERATION_ID, entityRow, journal),
      ...placeLinkInsertOrFail(db(), DEFAULT_TEST_FEDERATION_ID, placeRow, journal),
    ] as any);
    const rows = await journalFor(world.descId);
    expect(rows).toEqual([
      expect.objectContaining({ kind: "link", decisionId: "d-lj-1" }),
      expect.objectContaining({ kind: "link", decisionId: "d-lj-1" }),
    ]);
    // The same (description, record, role) under fresh ids: both ignored.
    await db().batch([
      ...entityLinkInsertOrFail(db(), DEFAULT_TEST_FEDERATION_ID, { ...entityRow, id: crypto.randomUUID() }, { ...journal, decisionId: "d-lj-2" }),
      ...placeLinkInsertOrFail(db(), DEFAULT_TEST_FEDERATION_ID, { ...placeRow, id: crypto.randomUUID() }, { ...journal, decisionId: "d-lj-2" }),
    ] as any);
    expect(await entityLinks(world.descId)).toHaveLength(1);
    expect(await placeLinks(world.descId)).toHaveLength(1);
    expect(await journalFor(world.descId)).toHaveLength(2);
  });
});

describe("link edits, reorders and removals are journalled", () => {
  async function entityLink(extra: Partial<typeof schema.descriptionEntities.$inferInsert> = {}) {
    const id = crypto.randomUUID();
    await db().insert(schema.descriptionEntities).values({
      id,
      descriptionId: world.descId,
      entityId: world.entityId,
      role: "creator",
      sequence: 0,
      attributes: '{"office":"Escribano","age":"30"}',
      createdAt: 1000,
      ...extra,
    });
    return id;
  }
  async function placeLink(extra: Partial<typeof schema.descriptionPlaces.$inferInsert> = {}) {
    const id = crypto.randomUUID();
    await db().insert(schema.descriptionPlaces).values({ id, descriptionId: world.descId, placeId: world.placeId, role: "mentioned", createdAt: 1000, ...extra });
    return id;
  }
  const link = async (id: string) => (await db().select().from(schema.descriptionEntities).where(eq(schema.descriptionEntities.id, id)).get())!;
  const plink = async (id: string) => (await db().select().from(schema.descriptionPlaces).where(eq(schema.descriptionPlaces.id, id)).get())!;
  const kinds = async () => (await journalFor(world.descId)).map((r) => r.kind);
  const diffs = async () => (await journalFor(world.descId)).map((r) => JSON.parse(r.diff));

  it("update_entity_link writes unlink with the content before and link with the content after", async () => {
    const linkId = await entityLink();
    const before = await link(linkId);
    expect(await post(descriptionAction, world.descId, { _action: "update_entity_link", linkId, role: "recipient", function: "Alcalde" })).toMatchObject({ ok: true });
    const rows = await journalFor(world.descId);
    expect(rows.map((r) => r.kind)).toEqual(["unlink", "link"]);
    expect(JSON.parse(rows[0].diff)).toEqual(unlinkDiff(before));
    expect(JSON.parse(rows[1].diff)).toEqual(linkDiff(await link(linkId)));
    expect(JSON.parse(rows[1].diff)).toMatchObject({ role: "recipient", attributes: '{"office":"Alcalde","age":"30"}' });
    for (const r of rows) expect(r).toMatchObject({ recordType: "description", userId: user.id, runId: null });
  });

  it("remove_entity_link writes one unlink row with the removed link's content", async () => {
    const linkId = await entityLink();
    const before = await link(linkId);
    expect(await post(descriptionAction, world.descId, { _action: "remove_entity_link", linkId })).toMatchObject({ ok: true });
    expect(await kinds()).toEqual(["unlink"]);
    expect(await diffs()).toEqual([unlinkDiff(before)]);
  });

  it("the entity page's edit_description_link and unlink_description journal as the description page does", async () => {
    const linkId = await entityLink();
    const before = await link(linkId);
    expect(await post(entityAction, world.entityId, { _action: "edit_description_link", linkId, role: "witness", sequence: "3" })).toMatchObject({ ok: true });
    const after = await link(linkId);
    expect(after.sequence).toBe(3);
    expect(await post(entityAction, world.entityId, { _action: "unlink_description", linkId })).toMatchObject({ ok: true });
    expect(await kinds()).toEqual(["unlink", "link", "unlink"]);
    expect(await diffs()).toEqual([unlinkDiff(before), linkDiff(after), unlinkDiff(after)]);
  });

  it("update_place_link, remove_place_link and the place page's edit and unlink journal the place link", async () => {
    const a = await placeLink();
    const aBefore = await plink(a);
    expect(await post(descriptionAction, world.descId, { _action: "update_place_link", linkId: a, role: "subject" })).toMatchObject({ ok: true });
    const aAfter = await plink(a);
    expect(await post(descriptionAction, world.descId, { _action: "remove_place_link", linkId: a })).toMatchObject({ ok: true });
    expect(await diffs()).toEqual([unlinkDiff(aBefore), linkDiff(aAfter), unlinkDiff(aAfter)]);
    expect(await kinds()).toEqual(["unlink", "link", "unlink"]);

    const b = await placeLink({ role: "venue" });
    const bBefore = await plink(b);
    expect(await post(placeAction, world.placeId, { _action: "edit_description_link", linkId: b, role: "sent_from", roleNote: "Una nota" })).toMatchObject({ ok: true });
    const bAfter = await plink(b);
    expect(bAfter).toMatchObject({ role: "sent_from", roleNote: "Una nota" });
    expect(await post(placeAction, world.placeId, { _action: "unlink_description", linkId: b })).toMatchObject({ ok: true });
    expect((await diffs()).slice(3)).toEqual([unlinkDiff(bBefore), linkDiff(bAfter), unlinkDiff(bAfter)]);
  });

  it("reorder_entity_link swaps the two sequences in one batch and journals both links", async () => {
    const a = await entityLink({ sequence: 0 });
    const b = await entityLink({ role: "witness", sequence: 1 });
    const [aBefore, bBefore] = [await link(a), await link(b)];
    expect(await post(descriptionAction, world.descId, { _action: "reorder_entity_link", linkId: a, direction: "down" })).toMatchObject({ ok: true });
    expect([(await link(a)).sequence, (await link(b)).sequence]).toEqual([1, 0]);
    expect(await kinds()).toEqual(["unlink", "link", "unlink", "link"]);
    expect(await diffs()).toEqual([unlinkDiff(aBefore), linkDiff(await link(a)), unlinkDiff(bBefore), linkDiff(await link(b))]);
  });

  it("a refused edit or removal writes no row", async () => {
    const linkId = await entityLink();
    const partner = await entityLink({ role: "witness", relatedTo: linkId });
    // A relation side as the form read it.
    const side = { relatedToAsRead: "", namedByAsRead: partner };
    expect(await post(descriptionAction, world.descId, { _action: "update_entity_link", linkId, role: "recipient", ...side })).toMatchObject({ ok: false, error: "relation_side_save" });
    expect(await post(descriptionAction, world.descId, { _action: "remove_entity_link", linkId, ...side })).toMatchObject({ ok: false, error: "relation_side_remove" });
    // A relation side the form sent no relation for: refused by the statement.
    expect(await post(descriptionAction, world.descId, { _action: "update_entity_link", linkId, role: "recipient" })).toMatchObject({ ok: false });
    expect(await post(descriptionAction, world.descId, { _action: "remove_entity_link", linkId })).toMatchObject({ ok: false });
    expect(await post(entityAction, world.entityId, { _action: "edit_description_link", linkId, role: "recipient" })).toMatchObject({ ok: false });
    expect(await post(entityAction, world.entityId, { _action: "unlink_description", linkId })).toMatchObject({ ok: false });
    // A role the list does not approve.
    const plain = await entityLink({ entityId: world.entityId, role: "author" });
    expect(await post(descriptionAction, world.descId, { _action: "update_entity_link", linkId: plain, role: "unknown-role" })).toMatchObject({ ok: false });
    const p = await placeLink();
    expect(await post(descriptionAction, world.descId, { _action: "update_place_link", linkId: p, role: "unknown-role" })).toMatchObject({ ok: false });
    expect(await post(placeAction, world.placeId, { _action: "edit_description_link", linkId: p, role: "unknown-role" })).toMatchObject({ ok: false });
    // A link of another description.
    const repo = await createTestRepository({ tenantId: A, code: "repo-lj-2" });
    const other = await createTestDescription({ tenantId: A, repositoryId: repo.id, referenceCode: "LJ-2" });
    const elsewhere = crypto.randomUUID();
    await db().insert(schema.descriptionPlaces).values({ id: elsewhere, descriptionId: other.id, placeId: world.placeId, role: "mentioned", createdAt: 1000 });
    expect(await post(descriptionAction, world.descId, { _action: "remove_place_link", linkId: elsewhere })).toBeInstanceOf(Response);
    expect(await journalFor(world.descId)).toEqual([]);
    expect(await journalFor(other.id)).toEqual([]);
  });

  it("an edit whose relation changed after the read writes no row", async () => {
    const linkId = await entityLink();
    // The form read the link outside every relation; a partner names it before the post.
    await entityLink({ role: "witness", relatedTo: linkId });
    const outside = { relatedToAsRead: "", namedByAsRead: "" };
    expect(await post(descriptionAction, world.descId, { _action: "update_entity_link", linkId, role: "recipient", ...outside })).toMatchObject({ ok: false, error: "relation_changed_save" });
    expect(await post(descriptionAction, world.descId, { _action: "remove_entity_link", linkId, ...outside })).toMatchObject({ ok: false, error: "relation_changed_remove" });
    expect(await journalFor(world.descId)).toEqual([]);
  });

  it("a swap whose first link moved after the read moves neither link and writes no row", async () => {
    const a = await entityLink({ sequence: 0 });
    const b = await entityLink({ role: "witness", sequence: 1 });
    // Another edit sets A to 1 between the helper's read (A=0, B=1) and its batch.
    let raced = false;
    const DB = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (statements: D1PreparedStatement[]) => {
            if (!raced) {
              raced = true;
              await target.prepare("UPDATE description_entities SET sequence = 1 WHERE id = ?").bind(a).run();
            }
            return target.batch(statements);
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const moved = await swapEntityLinkSequences(drizzle(DB, { schema }), { id: a, sequence: 0 }, { id: b, sequence: 1 }, { userId: user.id, now: 9000 });
    expect(moved).toBe(false);
    expect([(await link(a)).sequence, (await link(b)).sequence]).toEqual([1, 1]);
    expect(await journalFor(world.descId)).toEqual([]);
  });

  it("a reorder at the edge (no adjacent link) writes no row", async () => {
    const a = await entityLink({ sequence: 0 });
    expect(await post(descriptionAction, world.descId, { _action: "reorder_entity_link", linkId: a, direction: "up" })).toMatchObject({ ok: false });
    expect(await post(descriptionAction, world.descId, { _action: "reorder_entity_link", linkId: a, direction: "down" })).toMatchObject({ ok: false });
    expect((await link(a)).sequence).toBe(0);
    expect(await journalFor(world.descId)).toEqual([]);
  });
});

// @version v0.10.0
