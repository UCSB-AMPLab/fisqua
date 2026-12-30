/**
 * Tests — people and places linked to entries
 *
 * This suite pins, against workerd's D1, who may link people and places
 * to an entry in the project description editor and how the writes are
 * guarded (`app/lib/entry-links.server.ts`,
 * `app/lib/entry-links-action.server.ts`):
 *
 *   - the task's doer, and a volunteer whose task covers the entry, add,
 *     change, reorder and remove links through the editor route's action;
 *   - a Reviewer reviewing the entry, and a cataloguer who does not hold
 *     its task, are refused, and write nothing;
 *   - a change or removal of a link changed since the page read it is
 *     refused (`link_changed`); a duplicate link is refused;
 *   - a role the federation's list does not approve is refused;
 *   - the values as read carry every field and the record: a token
 *     missing one, or naming the record a split moved the link away
 *     from, is refused (`link_changed`);
 *   - a link to a record merged away since it was chosen is refused
 *     (`record_merged`);
 *   - every write runs the access's guards in its batch: an entry
 *     submitted or approved between the check and the batch refuses a
 *     lead's write (`entry_changed`);
 *   - a person's edit clears the link's proposal task;
 *   - a reorder sends the whole order seen and the order wanted; a gap in
 *     the stored order does not stop it, and a stale order is refused;
 *   - on an approved entry, a lead may change only a role the federation
 *     no longer approves, and only to another role it approves;
 *   - there, a lead (and no one else) gets the links to records no
 *     longer available in the workspace, unnamed, and may remove those only,
 *     as read; the removal changes the entry's fingerprint;
 *   - the record search answers the doer when it names the entry, and
 *     refuses them when it does not; a volunteer's search naming the
 *     entry passes the volunteer gate.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID as F, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { holdVolume, seedEntry, seedMember, seedProject, seedVolume } from "../helpers/project-volumes";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { seedRoleLists } from "../helpers/vocabulary";
import { giveTask, writeIdOf } from "../helpers/task-envelope";
import { grantContext, tenantContext, userContext, type User } from "../../app/context";
import { confineVolunteer } from "../../app/lib/volunteer.server";
import * as editor from "../../app/routes/_auth.description.$projectId.$entryId";
import * as entitiesRoute from "../../app/routes/_auth.admin.entities";

const tenant = () => makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: true });

function context(user: User): any {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, tenant());
  ctx.set(grantContext, null);
  (ctx as any).cloudflare = { env };
  return ctx;
}

async function post(user: User, projectId: string, entryId: string, fields: Record<string, string>, beforeBatch?: string): Promise<{ status: number; body: any }> {
  const request = new Request(`https://neogranadina.fisqua.test/projects/${projectId}/describe/${entryId}`, { method: "POST", body: new URLSearchParams(fields) });
  const ctx = context(user);
  // With `beforeBatch`, that statement runs just before the write's batch: after every check the action makes.
  if (beforeBatch) {
    const DB = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") return async (statements: D1PreparedStatement[]) => (await target.prepare(beforeBatch).run(), target.batch(statements));
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    (ctx as any).cloudflare = { env: { ...env, DB } };
  }
  const out = (await editor.action({ request, context: ctx, params: { projectId, entryId } } as any)) as any;
  if (out instanceof Response) return { status: out.status, body: await out.json() };
  return { status: 200, body: out };
}

const links = async (entryId: string) =>
  (await env.DB.prepare("SELECT id, entity_id, role, role_note, sequence, honorific, name_as_recorded, attributes, attribution_certainty, proposal_task_id FROM entry_entities WHERE entry_id = ? ORDER BY sequence, created_at, id").bind(entryId).all<any>()).results;
const placeLinks = async (entryId: string) => (await env.DB.prepare("SELECT id, place_id, role, attribution_certainty FROM entry_places WHERE entry_id = ?").bind(entryId).all<any>()).results;

const asReadOf = (row: any) =>
  JSON.stringify({
    entityId: row.entity_id,
    role: row.role,
    roleNote: row.role_note ?? null,
    sequence: row.sequence,
    honorific: row.honorific,
    nameAsRecorded: row.name_as_recorded,
    attributes: row.attributes,
    attributionCertainty: row.attribution_certainty,
  });
const order = (rows: any[]) => JSON.stringify(rows.map((r) => r.id));

describe("people and places on entries", () => {
  let cat: User, other: User, rev: User, vol: User;
  let projectId: string, entryId: string, volEntry: string, entityA: string, entityB: string, placeA: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    await env.DB.prepare("UPDATE tenants SET volunteers_enabled = 1 WHERE id = ?").bind(T).run();
    await seedRoleLists(F, [
      { list: "entity_role", code: "creator", position: 1 },
      { list: "entity_role", code: "subject", position: 2 },
      { list: "entity_role", code: "witness", position: 3, status: "deprecated" },
      { list: "place_role", code: "created", position: 1 },
    ]);
    const u = async (standing: User["standing"]) => makeUserContext({ id: (await createTestUser()).id, standing });
    cat = await u("cataloguer");
    other = await u("cataloguer");
    rev = await u("reviewer");
    vol = await u("volunteer");
    projectId = await seedProject(cat.id);
    await seedMember(projectId, cat.id, "cataloguer");
    await seedMember(projectId, other.id, "cataloguer");
    await seedMember(projectId, rev.id, "reviewer");
    await seedMember(projectId, vol.id, "member", "volunteer");
    const volumeId = await seedVolume({ projectId, status: "approved" });
    await holdVolume(projectId, volumeId, 10);
    entryId = await seedEntry(volumeId, 0, "unassigned");
    volEntry = await seedEntry(volumeId, 1, "unassigned");
    await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id }, { reviewerId: rev.id });
    await giveTask("cataloguing.description", projectId, { type: "entry", id: volEntry }, { userId: vol.id, standing: "volunteer" });
    entityA = (await createTestEntity({ displayName: "Ana", entityCode: "ne-a" })).id;
    entityB = (await createTestEntity({ displayName: "Bea", entityCode: "ne-b" })).id;
    placeA = (await createTestPlace({ label: "Honda", placeCode: "nl-a" })).id;
  });

  it("the doer adds, changes, reorders and removes links", async () => {
    expect((await post(cat, projectId, entryId, { _action: "link_entity", entityId: entityA, role: "creator", sequence: "0", function: "escribano", nameAsRecorded: "Ana R.", attributionCertainty: "probable" })).body).toEqual({ ok: true, message: "entity_linked" });
    expect((await post(cat, projectId, entryId, { _action: "link_entity", entityId: entityB, role: "subject", sequence: "1" })).body.ok).toBe(true);
    expect((await post(cat, projectId, entryId, { _action: "link_place", placeId: placeA, role: "created" })).body).toEqual({ ok: true, message: "place_linked" });
    let rows = await links(entryId);
    expect(rows.map((r) => [r.entity_id, r.role, r.sequence, r.name_as_recorded, JSON.parse(r.attributes), r.attribution_certainty])).toEqual([
      [entityA, "creator", 0, "Ana R.", { office: "escribano" }, "probable"],
      [entityB, "subject", 1, null, {}, null],
    ]);
    // Changed, with the link as read.
    expect((await post(cat, projectId, entryId, { _action: "update_entity_link", linkId: rows[0].id, asRead: asReadOf(rows[0]), role: "subject", function: "notario", nameAsRecorded: "Ana", honorific: "doña" })).body).toEqual({ ok: true, message: "updated" });
    // Reordered.
    expect((await post(cat, projectId, entryId, { _action: "reorder_entity_link", asReadOrder: order(rows), order: order([rows[1], rows[0]]) })).body.ok).toBe(true);
    rows = await links(entryId);
    expect(rows.map((r) => [r.entity_id, r.role, r.honorific, JSON.parse(r.attributes)])).toEqual([
      [entityB, "subject", null, {}],
      [entityA, "subject", "doña", { office: "notario" }],
    ]);
    // Removed.
    expect((await post(cat, projectId, entryId, { _action: "remove_entity_link", linkId: rows[0].id, asRead: asReadOf(rows[0]) })).body).toEqual({ ok: true, message: "link_removed" });
    const place = (await placeLinks(entryId))[0];
    expect((await post(cat, projectId, entryId, { _action: "remove_place_link", linkId: place.id, asRead: JSON.stringify({ placeId: placeA, role: "created", roleNote: null, attributionCertainty: null }) })).body.ok).toBe(true);
    expect((await links(entryId)).map((r) => r.entity_id)).toEqual([entityA]);
    expect(await placeLinks(entryId)).toEqual([]);
  });

  it("a volunteer whose task covers the entry links a person to it", async () => {
    expect((await post(vol, projectId, volEntry, { _action: "link_entity", entityId: entityA, role: "creator" })).body.ok).toBe(true);
    expect((await post(vol, projectId, entryId, { _action: "link_entity", entityId: entityA, role: "creator" })).status).toBe(403);
    expect(await links(entryId)).toEqual([]);
  });

  it("a Reviewer reviewing the entry, and a cataloguer without its task, are refused", async () => {
    expect((await post(other, projectId, entryId, { _action: "link_entity", entityId: entityA, role: "creator" })).status).toBe(403);
    // The entry in review: its reviewer reads only, and so does its doer.
    await env.DB.prepare("UPDATE entries SET title = 't', resource_type = 'texto', date_expression = 'd', scope_content = 's', language = 'spa', extent = 'e', description_status = 'in_progress' WHERE id = ?").bind(entryId).run();
    const { submitTask } = await import("../../app/lib/tasks/envelope.server");
    const { loadTaskActor } = await import("../../app/lib/tasks/actor.server");
    const { db } = await import("../helpers/task-envelope");
    const { openTaskFor } = await import("../../app/lib/tasks/subject-task.server");
    const task = (await openTaskFor(db(), T, "cataloguing.description", { type: "entry", id: entryId }))!;
    expect(await submitTask({ db: db(), tenant: tenant() as any, actor: await loadTaskActor(db(), tenant(), cat), now: Date.now() }, { taskId: task.id, expectedWriteId: await writeIdOf(task.id) })).toEqual({ ok: true });
    expect((await post(rev, projectId, entryId, { _action: "link_entity", entityId: entityA, role: "creator" })).status).toBe(403);
    expect((await post(cat, projectId, entryId, { _action: "link_entity", entityId: entityA, role: "creator" })).status).toBe(403);
    expect(await links(entryId)).toEqual([]);
  });

  it("refuses a change to a link changed since it was read, a duplicate, and a role the list does not approve", async () => {
    await post(cat, projectId, entryId, { _action: "link_entity", entityId: entityA, role: "creator" });
    const [row] = await links(entryId);
    const stale = asReadOf(row);
    await env.DB.prepare("UPDATE entry_entities SET honorific = 'don' WHERE id = ?").bind(row.id).run();
    expect((await post(cat, projectId, entryId, { _action: "update_entity_link", linkId: row.id, asRead: stale, role: "subject" })).body).toEqual({ ok: false, error: "link_changed" });
    expect((await post(cat, projectId, entryId, { _action: "remove_entity_link", linkId: row.id, asRead: stale })).body).toEqual({ ok: false, error: "link_changed" });
    expect((await post(cat, projectId, entryId, { _action: "link_entity", entityId: entityA, role: "creator" })).body).toEqual({ ok: false, error: "duplicate_link" });
    expect((await post(cat, projectId, entryId, { _action: "link_entity", entityId: entityB, role: "witness" })).body).toEqual({ ok: false, error: "role_refused" });
    expect((await post(cat, projectId, entryId, { _action: "link_entity", entityId: entityB, role: "no-such-role" })).body).toEqual({ ok: false, error: "role_refused" });
    expect((await links(entryId)).map((r) => [r.role, r.honorific])).toEqual([["creator", "don"]]);
  });

  it("refuses a token missing a field, one naming the record the link has left, and a record merged away", async () => {
    await post(cat, projectId, entryId, { _action: "link_entity", entityId: entityA, role: "creator" });
    const [row] = await links(entryId);
    const full = JSON.parse(asReadOf(row));
    const { honorific: _h, ...missing } = full;
    expect((await post(cat, projectId, entryId, { _action: "remove_entity_link", linkId: row.id, asRead: JSON.stringify(missing) })).body).toEqual({ ok: false, error: "link_changed" });
    expect((await post(cat, projectId, entryId, { _action: "remove_entity_link", linkId: row.id, asRead: "{}" })).body).toEqual({ ok: false, error: "link_changed" });
    // A split moved the link to another record: the token names the old one.
    await env.DB.prepare("UPDATE entry_entities SET entity_id = ? WHERE id = ?").bind(entityB, row.id).run();
    expect((await post(cat, projectId, entryId, { _action: "remove_entity_link", linkId: row.id, asRead: JSON.stringify(full) })).body).toEqual({ ok: false, error: "link_changed" });
    expect(await links(entryId)).toHaveLength(1);
    // A record merged away after it was chosen.
    await env.DB.prepare("UPDATE entities SET merged_into = ? WHERE id = ?").bind(entityB, entityA).run();
    expect((await post(cat, projectId, entryId, { _action: "link_entity", entityId: entityA, role: "subject" })).body).toEqual({ ok: false, error: "record_merged" });
    expect(await links(entryId)).toHaveLength(1);
  });

  it("a write runs the access's guards in its batch, and a person's edit clears the link's proposal task", async () => {
    const lead = makeUserContext({ id: (await createTestUser()).id, standing: "cataloguer" });
    await seedMember(projectId, lead.id, "lead");
    await env.DB.prepare("UPDATE entries SET description_status = 'in_progress' WHERE id = ?").bind(entryId).run();
    await post(lead, projectId, entryId, { _action: "link_entity", entityId: entityA, role: "creator" });
    const [row] = await links(entryId);
    const task = (await env.DB.prepare("SELECT id FROM tasks LIMIT 1").first<{ id: string }>())!.id;
    await env.DB.prepare("UPDATE entry_entities SET proposal_task_id = ? WHERE id = ?").bind(task, row.id).run();
    expect((await post(lead, projectId, entryId, { _action: "update_entity_link", linkId: row.id, asRead: asReadOf(row), role: "subject" })).body).toEqual({ ok: true, message: "updated" });
    expect((await links(entryId))[0]).toMatchObject({ role: "subject", proposal_task_id: null });
    // The entry approved between the access check and the batch.
    const { entryLinkAccess, composeEntryLinkRemove, ENTRY_NOT_EDITABLE } = await import("../../app/lib/entry-links.server");
    const { isBatchGuardError } = await import("../../app/lib/batch-guard.server");
    const { drizzle } = await import("drizzle-orm/d1");
    const db = drizzle(env.DB);
    const ctx = new RouterContextProvider();
    ctx.set(userContext, lead);
    ctx.set(tenantContext, tenant());
    (ctx as any).cloudflare = { env };
    const access = await entryLinkAccess(db, ctx as any, entryId);
    if (!access.ok) throw new Error("no access");
    await env.DB.prepare("UPDATE entries SET description_status = 'approved' WHERE id = ?").bind(entryId).run();
    const [now] = await links(entryId);
    const err = await db.batch([...access.guards, ...composeEntryLinkRemove(db, { kind: "entity", linkId: now.id, entryId, asRead: JSON.parse(asReadOf(now)) })] as any).catch((e) => e);
    expect(isBatchGuardError(err, ENTRY_NOT_EDITABLE)).toBe(true);
    expect(await links(entryId)).toHaveLength(1);
  });

  it("reorders by the whole order, across a gap, and refuses a stale order", async () => {
    for (const [e, role] of [[entityA, "creator"], [entityB, "creator"], [entityB, "subject"]] as const) {
      expect((await post(cat, projectId, entryId, { _action: "link_entity", entityId: e, role })).body.ok).toBe(true);
    }
    let rows = await links(entryId);
    expect(rows.map((r) => r.sequence)).toEqual([0, 1, 2]);
    // The middle one removed leaves 0 and 2.
    expect((await post(cat, projectId, entryId, { _action: "remove_entity_link", linkId: rows[1].id, asRead: asReadOf(rows[1]) })).body.ok).toBe(true);
    rows = await links(entryId);
    expect(rows.map((r) => r.sequence)).toEqual([0, 2]);
    expect((await post(cat, projectId, entryId, { _action: "reorder_entity_link", asReadOrder: order(rows), order: order([rows[1], rows[0]]) })).body.ok).toBe(true);
    const after = await links(entryId);
    expect(after.map((r) => [r.id, r.sequence])).toEqual([[rows[1].id, 0], [rows[0].id, 1]]);
    // The page still shows the old order: refused, nothing moves.
    expect((await post(cat, projectId, entryId, { _action: "reorder_entity_link", asReadOrder: order(rows), order: order([rows[1], rows[0]]) })).body).toEqual({ ok: false, error: "link_changed" });
    expect((await post(cat, projectId, entryId, { _action: "reorder_entity_link", asReadOrder: order(after), order: JSON.stringify([after[0].id]) })).body).toEqual({ ok: false, error: "generic" });
    expect((await links(entryId)).map((r) => r.id)).toEqual(after.map((r) => r.id));
  });

  it("on an approved entry, a lead changes only a role the federation no longer approves", async () => {
    const lead = makeUserContext({ id: (await createTestUser()).id, standing: "cataloguer" });
    await seedMember(projectId, lead.id, "lead");
    await env.DB.prepare("UPDATE entries SET description_status = 'in_progress' WHERE id = ?").bind(entryId).run();
    await post(lead, projectId, entryId, { _action: "link_entity", entityId: entityA, role: "creator" });
    await post(lead, projectId, entryId, { _action: "link_entity", entityId: entityB, role: "subject" });
    await env.DB.batch([
      env.DB.prepare("UPDATE entries SET description_status = 'approved' WHERE id = ?").bind(entryId),
      env.DB.prepare("UPDATE vocabulary_values SET status = 'deprecated' WHERE federation_id = ? AND list = 'entity_role' AND code = 'creator'").bind(F),
    ]);
    const [a, b] = await links(entryId);
    // Not a new link, not another field, not a role still approved.
    expect((await post(lead, projectId, entryId, { _action: "link_entity", entityId: entityB, role: "creator" })).status).toBe(403);
    expect((await post(lead, projectId, entryId, { _action: "remove_entity_link", linkId: a.id, asRead: asReadOf(a) })).body).toEqual({ ok: false, error: "not_allowed" });
    expect((await post(lead, projectId, entryId, { _action: "update_entity_link", linkId: b.id, asRead: asReadOf(b), role: "creator" })).body).toEqual({ ok: false, error: "not_allowed" });
    expect((await post(cat, projectId, entryId, { _action: "update_entity_link", linkId: a.id, asRead: asReadOf(a), role: "subject" })).status).toBe(403);
    // The refused role kept, or changed to another role that is not approved: refused, nothing written.
    expect((await post(lead, projectId, entryId, { _action: "update_entity_link", linkId: a.id, asRead: asReadOf(a), role: "creator" })).body).toEqual({ ok: false, error: "role_refused" });
    expect((await post(lead, projectId, entryId, { _action: "update_entity_link", linkId: a.id, asRead: asReadOf(a), role: "no_such_role" })).body).toEqual({ ok: false, error: "role_refused" });
    expect((await links(entryId)).find((r) => r.id === a.id)).toMatchObject({ role: "creator" });
    // The refused role, changed; the name as recorded posted with it is not written.
    expect((await post(lead, projectId, entryId, { _action: "update_entity_link", linkId: a.id, asRead: asReadOf(a), role: "subject", nameAsRecorded: "Otra" })).body).toEqual({ ok: true, message: "updated" });
    expect((await links(entryId)).find((r) => r.id === a.id)).toMatchObject({ role: "subject", name_as_recorded: null });
  });

  it("on an approved entry, a lead sees a link to a record no longer available in the workspace, unnamed, and removes only that one", async () => {
    const lead = makeUserContext({ id: (await createTestUser()).id, standing: "cataloguer" });
    await seedMember(projectId, lead.id, "lead");
    await env.DB.prepare("UPDATE entries SET description_status = 'in_progress' WHERE id = ?").bind(entryId).run();
    await post(lead, projectId, entryId, { _action: "link_entity", entityId: entityA, role: "creator" });
    await post(lead, projectId, entryId, { _action: "link_entity", entityId: entityB, role: "subject" });
    // Bea's record now belongs to another workspace, and the entry is approved.
    await env.DB.batch([
      env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(SECOND_TEST_TENANT_ID, entityB),
      env.DB.prepare("UPDATE entries SET description_status = 'approved' WHERE id = ?").bind(entryId),
    ]);
    const [a, b] = await links(entryId);
    const loadAs = async (user: User) =>
      (await editor.loader({ request: new Request(`https://neogranadina.fisqua.test/projects/${projectId}/describe/${entryId}`), context: context(user), params: { projectId, entryId } } as any)) as any;
    const page = await loadAs(lead);
    expect(page.entryLinks.entities.map((l: any) => l.id)).toEqual([a.id]);
    expect(page.hiddenLinks).toEqual({ entities: [{ id: b.id, asRead: expect.stringMatching(/^hidden:[0-9a-f]{64}$/) }], places: [] });
    // The token names nothing: no name, no field, no record id.
    for (const hidden of [JSON.stringify(page.hiddenLinks)]) {
      for (const value of ["Bea", entityB, "subject"]) expect(hidden).not.toContain(value);
    }
    // Whoever is not a lead or an admin gets no such rows.
    expect((await loadAs(cat)).hiddenLinks).toBeNull();
    const { entryFingerprint, readEntryLinkStamps } = await import("../../app/lib/promote/promote.server");
    const fingerprint = async () => {
      const entry = await env.DB.prepare("SELECT * FROM entries WHERE id = ?").bind(entryId).first<any>();
      const row = (await import("drizzle-orm/d1")).drizzle(env.DB, { schema: await import("../../app/db/schema") });
      const e = await row.query.entries.findFirst({ where: (t, { eq }) => eq(t.id, entry.id) });
      return entryFingerprint(e!, e!.startPage, (await readEntryLinkStamps(row, T, [entryId])).get(entryId));
    };
    const before = await fingerprint();
    // A visible link is not removed there; a cataloguer removes nothing; a stale token is refused.
    expect((await post(lead, projectId, entryId, { _action: "remove_entity_link", linkId: a.id, asRead: asReadOf(a) })).body).toEqual({ ok: false, error: "not_allowed" });
    expect((await post(cat, projectId, entryId, { _action: "remove_entity_link", linkId: b.id, asRead: asReadOf(b) })).status).toBe(403);
    expect((await post(lead, projectId, entryId, { _action: "remove_entity_link", linkId: b.id, asRead: asReadOf({ ...b, role: "creator" }) })).body).toEqual({ ok: false, error: "link_changed" });
    // A token of another link, or a forged one, stands for nothing.
    expect((await post(lead, projectId, entryId, { _action: "remove_entity_link", linkId: a.id, asRead: page.hiddenLinks.entities[0].asRead })).body).toEqual({ ok: false, error: "link_changed" });
    expect((await post(lead, projectId, entryId, { _action: "remove_entity_link", linkId: b.id, asRead: "hidden:" + "0".repeat(64) })).body).toEqual({ ok: false, error: "link_changed" });
    expect((await links(entryId)).map((r) => r.id)).toEqual([a.id, b.id]);
    // The hidden link, as read: removed, and the entry's fingerprint changes with it.
    expect((await post(lead, projectId, entryId, { _action: "remove_entity_link", linkId: b.id, asRead: page.hiddenLinks.entities[0].asRead })).body).toEqual({ ok: true, message: "link_removed" });
    expect((await links(entryId)).map((r) => r.id)).toEqual([a.id]);
    expect(await fingerprint()).not.toBe(before);
    expect((await loadAs(lead)).hiddenLinks).toEqual({ entities: [], places: [] });
  });

  it("on an approved entry, a link to a record merged away is listed once, unnamed, and a lead removes it", async () => {
    const lead = makeUserContext({ id: (await createTestUser()).id, standing: "cataloguer" });
    await seedMember(projectId, lead.id, "lead");
    await env.DB.prepare("UPDATE entries SET description_status = 'in_progress' WHERE id = ?").bind(entryId).run();
    await post(lead, projectId, entryId, { _action: "link_entity", entityId: entityA, role: "creator" });
    await post(lead, projectId, entryId, { _action: "link_entity", entityId: entityB, role: "subject" });
    // A link left on Bea's record after it was merged into Ana's, from before merges repointed entry links.
    await env.DB.batch([
      env.DB.prepare("UPDATE entities SET merged_into = ? WHERE id = ?").bind(entityA, entityB),
      env.DB.prepare("UPDATE entries SET description_status = 'approved' WHERE id = ?").bind(entryId),
    ]);
    const [a, b] = await links(entryId);
    const page = (await editor.loader({ request: new Request(`https://neogranadina.fisqua.test/projects/${projectId}/describe/${entryId}`), context: context(lead), params: { projectId, entryId } } as any)) as any;
    expect(page.entryLinks.entities.map((l: any) => l.id)).toEqual([a.id]);
    expect(page.hiddenLinks.entities.map((l: any) => l.id)).toEqual([b.id]);
    expect((await post(lead, projectId, entryId, { _action: "remove_entity_link", linkId: b.id, asRead: page.hiddenLinks.entities[0].asRead })).body).toEqual({ ok: true, message: "link_removed" });
    expect((await links(entryId)).map((r) => r.id)).toEqual([a.id]);
  });

  it("refuses a lead's or an admin's link write whose lead membership or admin access went after the check", async () => {
    const lead = makeUserContext({ id: (await createTestUser()).id, standing: "cataloguer" });
    await seedMember(projectId, lead.id, "lead");
    const admin = makeUserContext({ id: (await createTestUser({ isAdmin: true })).id, standing: "cataloguer", isAdmin: true });
    await env.DB.prepare("UPDATE entries SET description_status = 'in_progress' WHERE id = ?").bind(entryId).run();
    const link = { _action: "link_entity", entityId: entityA, role: "creator" };
    expect((await post(lead, projectId, entryId, link, `UPDATE project_members SET role = 'cataloguer' WHERE user_id = '${lead.id}'`)).body).toEqual({ ok: false, error: "not_allowed" });
    expect((await post(admin, projectId, entryId, link, `UPDATE users SET is_admin = 0 WHERE id = '${admin.id}'`)).body).toEqual({ ok: false, error: "not_allowed" });
    expect(await links(entryId)).toEqual([]);
    // On an approved entry, the same.
    await env.DB.batch([
      env.DB.prepare("UPDATE project_members SET role = 'lead' WHERE user_id = ?").bind(lead.id),
      env.DB.prepare("UPDATE users SET is_admin = 1 WHERE id = ?").bind(admin.id),
    ]);
    expect((await post(lead, projectId, entryId, link)).body.ok).toBe(true);
    const [row] = await links(entryId);
    await env.DB.batch([
      env.DB.prepare("UPDATE entries SET description_status = 'approved' WHERE id = ?").bind(entryId),
      env.DB.prepare("UPDATE vocabulary_values SET status = 'deprecated' WHERE federation_id = ? AND list = 'entity_role' AND code = 'creator'").bind(F),
    ]);
    const fix = { _action: "update_entity_link", linkId: row.id, asRead: asReadOf(row), role: "subject" };
    expect((await post(lead, projectId, entryId, fix, `DELETE FROM project_members WHERE user_id = '${lead.id}'`)).body).toEqual({ ok: false, error: "not_allowed" });
    expect((await post(admin, projectId, entryId, fix, `UPDATE users SET is_admin = 0 WHERE id = '${admin.id}'`)).body).toEqual({ ok: false, error: "not_allowed" });
    expect((await links(entryId))[0]).toMatchObject({ role: "creator" });
    // With the access still held, the write goes in.
    await env.DB.prepare("UPDATE users SET is_admin = 1 WHERE id = ?").bind(admin.id).run();
    expect((await post(admin, projectId, entryId, fix)).body).toEqual({ ok: true, message: "updated" });
  });

  it("refuses an approved entry's link removal once a grant-holder's membership or a platform admin's flag goes, whatever their other rows say", async () => {
    // A staff grant-holder from another workspace who leads a project holding the volume.
    const holder = makeUserContext({ id: (await createTestUser({ tenantId: SECOND_TEST_TENANT_ID })).id, tenantId: SECOND_TEST_TENANT_ID, standing: "cataloguer" });
    await env.DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, ?, 'staff', 1)").bind(crypto.randomUUID(), holder.id, F).run();
    await seedMember(projectId, holder.id, "lead");
    // An admin of another workspace, acting here as a platform admin (the acting user carries this workspace and every flag).
    const pa = await createTestUser({ tenantId: SECOND_TEST_TENANT_ID, isAdmin: true });
    await env.DB.prepare("UPDATE users SET is_platform_admin = 1 WHERE id = ?").bind(pa.id).run();
    const platform = makeUserContext({ id: pa.id, tenantId: T, standing: "reviewer", isAdmin: true, isSuperAdmin: true, isPlatformAdmin: true } as any);
    await env.DB.prepare("UPDATE entries SET description_status = 'in_progress' WHERE id = ?").bind(entryId).run();
    expect((await post(holder, projectId, entryId, { _action: "link_entity", entityId: entityA, role: "creator" })).body.ok).toBe(true);
    const [row] = await links(entryId);
    // The record now belongs to another workspace, and the entry is approved: the link is removable there, by its token.
    await env.DB.batch([
      env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(SECOND_TEST_TENANT_ID, entityA),
      env.DB.prepare("UPDATE entries SET description_status = 'approved' WHERE id = ?").bind(entryId),
    ]);
    const page = (await editor.loader({ request: new Request(`https://neogranadina.fisqua.test/projects/${projectId}/describe/${entryId}`), context: context(holder), params: { projectId, entryId } } as any)) as any;
    const remove = { _action: "remove_entity_link", linkId: row.id, asRead: page.hiddenLinks.entities[0].asRead };
    // The membership revoked, the project row kept.
    expect((await post(holder, projectId, entryId, remove, `DELETE FROM federation_memberships WHERE user_id = '${holder.id}'`)).body).toEqual({ ok: false, error: "not_allowed" });
    // The platform flag taken away; the admin flag of their own workspace does not count here.
    expect((await post(platform, projectId, entryId, remove, `UPDATE users SET is_platform_admin = 0 WHERE id = '${pa.id}'`)).body).toEqual({ ok: false, error: "not_allowed" });
    expect(await links(entryId)).toHaveLength(1);
    // With the flag back, the removal goes in.
    await env.DB.prepare("UPDATE users SET is_platform_admin = 1 WHERE id = ?").bind(pa.id).run();
    expect((await post(platform, projectId, entryId, remove)).body).toEqual({ ok: true, message: "link_removed" });
  });

  it("refuses an approved entry's link removal once a home admin's admin flag goes, though their super admin flag stays", async () => {
    const admin = makeUserContext({ id: (await createTestUser({ isAdmin: true })).id, standing: "cataloguer", isAdmin: true, isSuperAdmin: true } as any);
    await env.DB.prepare("UPDATE users SET is_super_admin = 1 WHERE id = ?").bind(admin.id).run();
    await env.DB.prepare("UPDATE entries SET description_status = 'in_progress' WHERE id = ?").bind(entryId).run();
    expect((await post(admin, projectId, entryId, { _action: "link_entity", entityId: entityA, role: "creator" })).body.ok).toBe(true);
    const [row] = await links(entryId);
    await env.DB.batch([
      env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(SECOND_TEST_TENANT_ID, entityA),
      env.DB.prepare("UPDATE entries SET description_status = 'approved' WHERE id = ?").bind(entryId),
    ]);
    const page = (await editor.loader({ request: new Request(`https://neogranadina.fisqua.test/projects/${projectId}/describe/${entryId}`), context: context(admin), params: { projectId, entryId } } as any)) as any;
    const remove = { _action: "remove_entity_link", linkId: row.id, asRead: page.hiddenLinks.entities[0].asRead };
    expect((await post(admin, projectId, entryId, remove, `UPDATE users SET is_admin = 0 WHERE id = '${admin.id}'`)).body).toEqual({ ok: false, error: "not_allowed" });
    expect(await links(entryId)).toHaveLength(1);
  });

  it("the record search answers the doer when it names the entry, and only then", async () => {
    const search = async (user: User, qs: string) => {
      const request = new Request(`https://neogranadina.fisqua.test/admin/entities?_search=true&q=Ana${qs}`);
      try {
        const res = (await entitiesRoute.loader({ request, context: context(user), params: {} } as any)) as Response;
        return { status: res.status, body: await res.json() };
      } catch (e) {
        if (e instanceof Response) return { status: e.status, body: null };
        throw e;
      }
    };
    const found = await search(cat, `&entryId=${entryId}`);
    expect(found.status).toBe(200);
    expect((found.body as any[]).map((r) => r.displayName)).toEqual(["Ana"]);
    expect((await search(cat, "")).status).toBe(403);
    expect((await search(other, `&entryId=${entryId}`)).status).toBe(403);
    expect((await search(vol, `&entryId=${volEntry}`)).status).toBe(200);
    // The volunteer gate lets a search naming an entry through, and nothing else under /admin.
    const gate = async (path: string) => {
      try {
        await (confineVolunteer as any)({ request: new Request(`https://neogranadina.fisqua.test${path}`, { headers: { "Sec-Fetch-Dest": "empty" } }), context: context(vol), params: {} }, async () => new Response(null));
        return 200;
      } catch (e) {
        return (e as Response).status;
      }
    };
    expect(await gate(`/admin/entities?_search=true&q=Ana&entryId=${volEntry}`)).toBe(200);
    expect(await gate("/admin/entities?_search=true&q=Ana")).toBe(404);
    expect(await gate(`/admin/entities?entryId=${volEntry}`)).toBe(404);
  });
});

// @version v0.12.0
