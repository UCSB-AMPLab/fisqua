/**
 * Tests — record proposals: who files, versions, duplicates, the way back
 *
 * This suite drives `authorities.proposal` and its filing against
 * workerd's D1, in the federation of `tests/helpers/proposal-world.ts`.
 * It pins that:
 *
 *   - a new record is proposed only by someone who works in the records
 *     area of their workspace, and a change only by someone who works in
 *     the authorities area;
 *   - an approval with changes cannot move a change's baseline: the
 *     version the proposer read is the stored proposal's, so a record
 *     changed since is refused `record_changed` whatever the edited
 *     result says;
 *   - a steward's own proposal is applied as it is filed, in one batch,
 *     while they are still a Reviewer and a steward as it is written;
 *   - two approvals of the same new name at once make one record: the
 *     second is refused `record_exists` inside its batch; a place of the
 *     same name and another type does not count; `confirmNew` lets the
 *     second through;
 *   - an approved change of a person's office points the record at the
 *     vocabulary term of the new office;
 *   - a place change that would leave the place inconsistent (exact with
 *     a radius, one coordinate, a written location beside coordinates) is
 *     refused, at filing and at approval;
 *   - a proposal whose serialized form passes 1,500,000 bytes is refused
 *     `too_large`;
 *   - the proposals on a description list both new records and changes,
 *     with their state; a sent-back one carries the steward's note and
 *     is resubmitted by its proposer;
 *   - an open proposal holds its cited description against deletion
 *     (`has_open_proposals`); a closed one lets it go, keeping the
 *     citation's code and title in the proposal;
 *   - a place split moves coordinates, precision, radius and written
 *     location as one unit.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { racingDb } from "../helpers/racing-d1";
import { writeIdOf } from "../helpers/task-envelope";
import { BOTH_AREAS, leadCtx, memberCtx, newPerson, newPlace, pdb, seedProposalWorld, type ProposalWorld } from "../helpers/proposal-world";
import { approveTask, readTask, sendBackTask } from "../../app/lib/tasks/envelope.server";
import { fileMemberProposal, resubmitMemberProposal } from "../../app/lib/tasks/member-proposal.server";
import { pendingProposalsFor } from "../../app/lib/proposal-form.server";
import { deleteDescription } from "../../app/lib/description-delete.server";
import { composeSplit } from "../../app/lib/authority-split.server";
import { taskGate } from "../../app/lib/pair-merge.server";
import { makeTenantContext } from "../helpers/context";

const count = async (q: string, ...binds: unknown[]) => (await env.DB.prepare(q).bind(...binds).first<{ n: number }>())!.n;

describe("record proposals, filing, versions and duplicates", () => {
  let w: ProposalWorld;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedProposalWorld();
  });

  const file = (proposal: unknown, by = w.proposer, areas: { records: boolean; authorities: boolean } = BOTH_AREAS) => fileMemberProposal(memberCtx(w, by, areas), { proposal, note: "" });
  const filed = async (proposal: unknown, by = w.proposer) => {
    const out = await file(proposal, by);
    if (!out.ok) throw new Error(JSON.stringify(out));
    return out.taskId;
  };
  const approve = async (taskId: string, editedResult?: unknown, note?: string) =>
    approveTask(leadCtx(w.steward), { taskId, editedResult, note, expectedWriteId: await writeIdOf(taskId) });
  const task = (id: string) => readTask(pdb(), DEFAULT_TEST_TENANT_ID, id);
  const change = async (id: string, changes: Record<string, unknown>, recordType = "entity") => {
    const table = recordType === "entity" ? "entities" : "places";
    const u = (await env.DB.prepare(`SELECT updated_at AS u FROM ${table} WHERE id = ?`).bind(id).first<{ u: number }>())!.u;
    return { action: "change", recordType, recordId: id, baseUpdatedAt: u, changes, cited: { descriptionId: w.citedId } };
  };

  it("takes a new record only from the records area, and a change only from the authorities area", async () => {
    expect(await file(newPerson(w.citedId), w.outsider, { records: false, authorities: true })).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await file(newPerson(w.citedId), w.outsider, { records: true, authorities: false })).toMatchObject({ ok: true });
    const e = await createTestEntity({ entityCode: "ne-fx0001", displayName: "Joseph Botero" });
    expect(await file(await change(e.id, { displayName: "José Botero" }), w.outsider, { records: true, authorities: false })).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await file(await change(e.id, { displayName: "José Botero" }), w.outsider, { records: false, authorities: true })).toMatchObject({ ok: true });
  });

  it("keeps the proposer's baseline when a steward edits a change", async () => {
    const e = await createTestEntity({ entityCode: "ne-fx0002", displayName: "Joseph Botero" });
    const proposal = await change(e.id, { displayName: "José Botero" });
    const taskId = await filed(proposal);
    await env.DB.prepare("UPDATE entities SET updated_at = updated_at + 7, history = 'newer' WHERE id = ?").bind(e.id).run();
    const refreshed = await change(e.id, { displayName: "José María Botero" });
    expect(await approve(taskId, refreshed, "Full name.")).toMatchObject({ ok: false, reason: "record_changed" });
    expect(await task(taskId)).toMatchObject({ state: "in_review" });
    expect((await pdb().select().from(schema.entities).where(eq(schema.entities.id, e.id)).get())!.history).toBe("newer");
  });

  for (const [what, change] of [
    ["standing", "UPDATE workspace_standings SET standing = 'cataloguer' WHERE user_id = ?"],
    ["stewardship", "UPDATE users SET is_admin = 0, is_records_admin = 1, is_authorities_admin = 1 WHERE id = ?"],
  ] as const) {
    it(`neither files nor applies a steward's own proposal once their ${what} is taken away before it is written`, async () => {
      const lead = (await pdb().select().from(schema.tenants).where(eq(schema.tenants.id, DEFAULT_TEST_TENANT_ID)).get())!;
      const db = drizzle(racingDb(async () => void (await env.DB.prepare(change).bind(w.steward.userId).run())), { schema });
      const out = await fileMemberProposal({ ...memberCtx(w, w.steward, BOTH_AREAS, lead), db }, { proposal: newPerson(w.leadDescId), note: "" });
      expect(out).toMatchObject({ ok: false, reason: "access_changed" });
      expect([await count("SELECT COUNT(*) AS n FROM tasks"), await count("SELECT COUNT(*) AS n FROM entities")]).toEqual([0, 0]);
    });
  }

  it("applies a steward's own proposal as it is filed", async () => {
    const lead = (await pdb().select().from(schema.tenants).where(eq(schema.tenants.id, DEFAULT_TEST_TENANT_ID)).get())!;
    const out = await fileMemberProposal(memberCtx(w, w.steward, BOTH_AREAS, lead), { proposal: newPerson(w.leadDescId), note: "" });
    expect(out).toMatchObject({ ok: true, applied: true });
    expect(await task((out as { taskId: string }).taskId)).toMatchObject({ state: "done", reviewRequired: false });
    expect(await count("SELECT COUNT(*) AS n FROM entities WHERE display_name = 'José María Botero' AND created_by = ?", w.steward.userId)).toBe(1);
  });

  it("makes one record of two approvals of the same name at once, and confirmNew lets the second through", async () => {
    const a = await filed(newPerson(w.citedId));
    const b = await filed(newPerson(w.citedId));
    const [x, y] = await Promise.all([approve(a), approve(b)]);
    expect([x, y].filter((r) => r.ok)).toHaveLength(1);
    expect([x, y].find((r) => !r.ok)).toMatchObject({ reason: "record_exists" });
    expect(await count("SELECT COUNT(*) AS n FROM entities")).toBe(1);
    const second = x.ok ? b : a;
    expect(await approve(second, { ...newPerson(w.citedId), confirmNew: true }, "Another man of this name.")).toEqual({ ok: true });
    expect(await count("SELECT COUNT(*) AS n FROM entities")).toBe(2);
  });

  it("does not take a place of another type for the same place", async () => {
    const town = await filed(newPlace(w.citedId));
    const river = await filed(newPlace(w.citedId, { placeType: "river" }));
    expect(await approve(town)).toEqual({ ok: true });
    expect(await approve(river)).toEqual({ ok: true });
  });

  it("points a changed office at its vocabulary term", async () => {
    const e = await createTestEntity({ entityCode: "ne-fx0003", displayName: "Joseph Botero" });
    const alcalde = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO vocabulary_terms (id, federation_id, canonical, status, entity_count, created_at, updated_at) VALUES (?, ?, 'alcalde', 'approved', 1, 1, 1)").bind(alcalde, DEFAULT_TEST_FEDERATION_ID).run();
    await env.DB.prepare("UPDATE entities SET primary_function = 'alcalde', primary_function_id = ? WHERE id = ?").bind(alcalde, e.id).run();
    const taskId = await filed(await change(e.id, { primaryFunction: "regidor" }));
    expect(await approve(taskId)).toEqual({ ok: true });
    const row = (await pdb().select().from(schema.entities).where(eq(schema.entities.id, e.id)).get())!;
    expect(row.primaryFunction).toBe("regidor");
    const term = await env.DB.prepare("SELECT canonical FROM vocabulary_terms WHERE id = ?").bind(row.primaryFunctionId).first<{ canonical: string }>();
    expect(term?.canonical).toBe("regidor");
  });

  it("refuses a place change that would leave the place inconsistent, at filing and at approval", async () => {
    const p = await createTestPlace({ placeCode: "nl-fx0001", label: "Honda", displayName: "Honda" });
    await env.DB.prepare("UPDATE places SET latitude = 5.2, longitude = -74.7, coordinate_precision = 'approximate', uncertainty_m = 2500 WHERE id = ?").bind(p.id).run();
    expect(await file(await change(p.id, { coordinatePrecision: "exact" }, "place"))).toMatchObject({ ok: false, reason: "invalid_result" });
    expect(await file(await change(p.id, { latitude: null }, "place"))).toMatchObject({ ok: false, reason: "invalid_result" });
    expect(await file(await change(p.id, { locationText: "On the river" }, "place"))).toMatchObject({ ok: false, reason: "invalid_result" });
    const ok = await filed(await change(p.id, { uncertaintyM: 500 }, "place"));
    const edited = await change(p.id, { uncertaintyM: 500, coordinatePrecision: "exact" }, "place");
    expect(await approve(ok, edited, "Exact.")).toMatchObject({ ok: false, reason: "invalid_result" });
    expect(await task(ok)).toMatchObject({ state: "in_review" });
  });

  it("refuses a proposal past 1,500,000 bytes", async () => {
    const e = await createTestEntity({ entityCode: "ne-fx0004", displayName: "Joseph Botero" });
    expect(await file(await change(e.id, { history: "x".repeat(1_600_000) }))).toMatchObject({ ok: false, reason: "too_large" });
  });

  it("lists new records and changes on the description with their state, and the proposer resubmits a sent-back one", async () => {
    const e = await createTestEntity({ entityCode: "ne-fx0005", displayName: "Joseph Botero" });
    const n = await filed(newPerson(w.citedId));
    const c = await filed(await change(e.id, { displayName: "José Botero" }));
    expect(await sendBackTask(leadCtx(w.steward), { taskId: n, note: "Which office?", expectedWriteId: await writeIdOf(n) })).toEqual({ ok: true });
    const listed = await pendingProposalsFor(pdb(), w.member.id, w.citedId);
    expect(listed.map((p) => [p.taskId, p.kind, p.state, p.note]).sort()).toEqual(
      [
        [n, "new", "sent_back", "Which office?"],
        [c, "change", "in_review", null],
      ].sort(),
    );
    expect(listed.find((p) => p.taskId === n)).toMatchObject({ proposerId: w.proposer.userId, name: "José María Botero" });
    expect(await resubmitMemberProposal(memberCtx(w, w.proposer), { taskId: n, proposal: newPerson(w.citedId, { office: "alcalde de primer voto" }), note: "", expectedWriteId: await writeIdOf(n) })).toEqual({ ok: true });
    expect((await pendingProposalsFor(pdb(), w.member.id, w.citedId)).find((p) => p.taskId === n)).toMatchObject({ state: "in_review", note: null });
  });

  it("holds the cited description while a proposal is open, and lets it go once closed, keeping the citation", async () => {
    const taskId = await filed(newPerson(w.citedId));
    const del = () => deleteDescription(pdb(), { tenantId: w.member.id, descriptionId: w.citedId, userId: w.proposer.userId, now: Date.now() });
    expect(await del()).toEqual({ ok: false, reason: "has_open_proposals", count: 1 });
    expect(await approve(taskId, { decision: "decline", note: "No." }, "No.")).toEqual({ ok: true });
    expect(await del()).toEqual({ ok: true });
    const row = (await pdb().select().from(schema.proposalTasks).where(eq(schema.proposalTasks.taskId, taskId)).get())!;
    expect(row.citedDescriptionId).toBeNull();
    expect(JSON.parse(row.payload).citedAs).toEqual({ referenceCode: "co-ahr-con-caj001-car001-d7258", title: "Libro capitular del Cabildo de Rionegro, 1800" });
  });

  it("moves a place's coordinates, precision, radius and written location as one unit in a split", async () => {
    const p = await createTestPlace({ placeCode: "nl-fx0002", label: "Honda", displayName: "Honda" });
    await env.DB.prepare("UPDATE places SET latitude = 5.2, longitude = -74.7, coordinate_precision = 'approximate', uncertainty_m = 2500 WHERE id = ?").bind(p.id).run();
    const tenant = makeTenantContext({ id: DEFAULT_TEST_TENANT_ID, authoritiesEnabled: true });
    const split = await composeSplit(pdb(), {
      tenant,
      gate: taskGate({ ...w.steward, isWorkspaceAdmin: true }),
      recordType: "place",
      sourceId: p.id,
      input: { reason: "two towns", nameA: "Honda", nameB: "Honda la vieja", choices: { coordinates: "new", tgnId: "original", hgisId: "original", whgId: "original" }, linkIds: [], force: false },
      now: Date.now(),
      journal: { taskId: null, userId: w.steward.userId, reviewedBy: null, now: Date.now() } as any,
    } as any);
    if (!split.ok) throw new Error(JSON.stringify(split));
    await pdb().batch(split.items as any);
    const original = (await pdb().select().from(schema.places).where(eq(schema.places.id, p.id)).get())!;
    const sibling = (await pdb().select().from(schema.places).where(eq(schema.places.label, "Honda la vieja")).get())!;
    expect([original.latitude, original.coordinatePrecision, original.uncertaintyM]).toEqual([null, null, null]);
    expect([sibling.latitude, sibling.coordinatePrecision, sibling.uncertaintyM]).toEqual([5.2, "approximate", 2500]);
  });
});

// @version v0.12.0
