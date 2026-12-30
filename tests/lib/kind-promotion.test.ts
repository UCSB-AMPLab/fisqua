/**
 * Tests — description creation as a task
 *
 * This suite drives the description creation kind
 * (`app/lib/tasks/kinds/promotion.server.ts`) through the envelope
 * against workerd's D1, on a volume of the task world's project whose
 * entries are approved. It pins that:
 *
 *   - filing covers the volume for reading and each entry chosen for
 *     work, in one task, and refuses an entry another open task covers
 *     or one that is not approved;
 *   - volunteers are never given it, and a release carries a note;
 *   - a Cataloguer's or a Reviewer's submission goes to review and
 *     creates nothing; a records admin, not named and not a member of
 *     the project, approves it, and the descriptions, their `create`
 *     rows (task, doer, approver), the entries and the parent's count
 *     are written; a Reviewer named on the task cannot approve it;
 *   - a records admin with the Reviewer standing who does the task has
 *     the work applied at submission, with no approver;
 *   - an entry edited between submission and approval refuses the
 *     approval with `record_changed`, and the task stays in review;
 *   - a result naming an entry the task does not cover, or a code
 *     twice, is refused;
 *   - a resegmentation that deletes a covered entry, and the volume's
 *     deletion, withdraw the task;
 *   - records admins find the task in To review without being members
 *     of its project;
 *   - an approval is refused when the parent description is gone, or
 *     when an entry's pages match none of the volume's (naming it), and
 *     a successful one stores each new description's manifest;
 *   - filing is refused once the project no longer holds the volume, and
 *     an approval is refused when an entry's fields changed under the same
 *     timestamp, or when an entry is too large to write.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { envCtx, seedTaskWorld, writeIdOf, type TaskWorld } from "../helpers/task-envelope";
import { createTestUser, storeAccess } from "../helpers/auth";
import { racingDb } from "../helpers/racing-d1";
import { codesFor, seedPromotionVolume, type PromotionVolume } from "../helpers/promotion";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { approveTask, fileTask, readTask, releaseTask, submitTask } from "../../app/lib/tasks/envelope.server";
import { reviewableBy } from "../../app/lib/tasks/subject-task.server";
import { saveEntries } from "../../app/lib/entries.server";
import { forceDeleteVolume } from "../../app/lib/volumes.server";
import type { TaskActor } from "../../app/lib/tasks/contract";
import type { PromotionResult } from "../../app/lib/tasks/kinds/promotion.server";
import { entryFingerprint } from "../../app/lib/promote/promote.server";
import { entries as entriesTable } from "../../app/db/schema";
import { eq } from "drizzle-orm";

const KIND = "cataloguing.promotion";
const ctx = (a: TaskActor | null) => envCtx(a, { kinds: TASK_KINDS });
const n = async (q: string, ...binds: unknown[]) => (await env.DB.prepare(q).bind(...binds).first<{ n: number }>())!.n;

/** The result a doer submits for the entries given: each with its code, its `updated_at` and its fingerprint as they are now. */
async function result(ids: readonly string[], prefix = "co-test-d"): Promise<PromotionResult> {
  const out: PromotionResult["entries"] = [];
  for (const c of codesFor(ids, prefix)) {
    const row = (await drizzle(env.DB).select().from(entriesTable).where(eq(entriesTable.id, c.entryId)).get())!;
    out.push({ id: c.entryId, referenceCode: c.referenceCode, updatedAt: row.updatedAt, fingerprint: await entryFingerprint(row, row.endPage as number) });
  }
  return { entries: out, pattern: prefix };
}

describe("description creation as a task", () => {
  let w: TaskWorld;
  let v: PromotionVolume;
  let recordsAdmin: TaskActor;
  let recordsAdminReviewer: TaskActor;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
    await env.DB.prepare("UPDATE federations SET manifest_base_url = 'https://manifests.example.test', manifest_bucket = 'test-manifests', manifest_endpoint = 'https://acct.r2.cloudflarestorage.com' WHERE id = (SELECT federation_id FROM tenants WHERE id = ?)")
      .bind(DEFAULT_TEST_TENANT_ID)
      .run();
    v = await seedPromotionVolume({ projectId: w.projectId, count: 4 });
    const ra = (await createTestUser({ name: "records admin" })).id;
    const rar = (await createTestUser({ name: "records admin reviewer" })).id;
    const base = { tenantId: DEFAULT_TEST_TENANT_ID, isWorkspaceAdmin: false, leadOf: new Set<string>(), isSteward: false };
    recordsAdmin = await storeAccess<TaskActor>({ ...base, userId: ra, standing: "cataloguer", areaAdmin: new Set(["records"]) });
    recordsAdminReviewer = await storeAccess<TaskActor>({ ...base, userId: rar, standing: "reviewer", areaAdmin: new Set(["records"]) });
  });

  async function file(entryIds: readonly string[], doer?: TaskActor, reviewerId?: string) {
    return fileTask(ctx(w.lead), {
      kind: KIND,
      projectId: w.projectId,
      subject: { type: "volume", id: v.volumeId },
      origin: { kind: "person" },
      assignTo: doer,
      reviewerId,
      payload: { entryIds },
    });
  }
  async function given(entryIds: readonly string[], doer: TaskActor, reviewerId?: string): Promise<string> {
    const out = await file(entryIds, doer, reviewerId);
    if (!out.ok) throw new Error(out.reason);
    return out.taskId;
  }
  const submit = async (doer: TaskActor, taskId: string, r: PromotionResult) => submitTask(ctx(doer), { taskId, result: r, expectedWriteId: await writeIdOf(taskId) });
  const approve = async (by: TaskActor, taskId: string) => approveTask(ctx(by), { taskId, expectedWriteId: await writeIdOf(taskId) });

  it("covers the volume for reading and each entry chosen for work, in one task", async () => {
    const taskId = await given(v.entryIds.slice(0, 3), w.cat);
    const rows = (await env.DB.prepare("SELECT record_type, record_id, access FROM task_records WHERE task_id = ?").bind(taskId).all()).results;
    expect(rows).toHaveLength(4);
    expect(rows).toContainEqual({ record_type: "volume", record_id: v.volumeId, access: "read" });
    for (const id of v.entryIds.slice(0, 3)) expect(rows).toContainEqual({ record_type: "entry", record_id: id, access: "work" });
  });

  it("covers 200 entries in one filing", async () => {
    const big = await seedPromotionVolume({ projectId: w.projectId, count: 200 });
    const out = await fileTask(ctx(w.lead), { kind: KIND, projectId: w.projectId, subject: { type: "volume", id: big.volumeId }, origin: { kind: "person" }, payload: { entryIds: big.entryIds } });
    expect(out.ok).toBe(true);
    expect(await n("SELECT count(*) AS n FROM task_records WHERE task_id = ?", (out as { taskId: string }).taskId)).toBe(201);
  });

  it("refuses an entry another open task covers, or one that is not approved", async () => {
    await given(v.entryIds.slice(0, 2), w.cat);
    expect(await file(v.entryIds.slice(1, 3), w.cat2)).toEqual({ ok: false, reason: "subject_state" });
    await env.DB.prepare("UPDATE entries SET description_status = 'described' WHERE id = ?").bind(v.entryIds[3]).run();
    expect(await file([v.entryIds[3]], w.cat2)).toEqual({ ok: false, reason: "subject_state" });
    expect(await file([v.entryIds[2]], w.cat2)).toMatchObject({ ok: true });
  });

  it("is never given to a volunteer, and a release carries a note", async () => {
    expect(await file(v.entryIds.slice(0, 1), w.vol)).toEqual({ ok: false, reason: "not_for_volunteers" });
    const taskId = await given(v.entryIds.slice(0, 1), w.cat);
    expect(await releaseTask(ctx(w.cat), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "note_required" });
    expect(await releaseTask(ctx(w.cat), { taskId, note: "No puedo", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
  });

  it("a Cataloguer's work goes to review; a records admin outside the project approves and the descriptions are written with the task", async () => {
    const taskId = await given(v.entryIds.slice(0, 3), w.cat);
    expect(await submit(w.cat, taskId, await result(v.entryIds.slice(0, 3)))).toEqual({ ok: true });
    expect((await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, taskId))!.state).toBe("in_review");
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(0);
    // A Reviewer without the records role may not apply it.
    expect(await approve(w.rev, taskId)).toEqual({ ok: false, reason: "not_allowed" });
    expect((await reviewableBy(ctx(null).db, ctx(null).tenant, recordsAdmin)).map((t) => t.id)).toEqual([taskId]);
    expect(await approve(recordsAdmin, taskId)).toEqual({ ok: true });
    expect(await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, taskId)).toMatchObject({ state: "done", reviewerId: recordsAdmin.userId });
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ? AND created_by = ? AND manifest_pending = 1", v.parentId, w.cat.userId)).toBe(3);
    expect(
      await n("SELECT count(*) AS n FROM changelog WHERE kind = 'create' AND task_id = ? AND user_id = ? AND reviewed_by = ?", taskId, w.cat.userId, recordsAdmin.userId),
    ).toBe(3);
    expect(await n("SELECT count(*) AS n FROM entries WHERE volume_id = ? AND description_status = 'promoted'", v.volumeId)).toBe(3);
    expect(await n("SELECT child_count AS n FROM descriptions WHERE id = ?", v.parentId)).toBe(3);
    const url = await env.DB.prepare("SELECT iiif_manifest_url AS u FROM descriptions WHERE reference_code = 'co-test-d001'").first<{ u: string }>();
    expect(url!.u).toBe("https://manifests.example.test/neogranadina/iiif/co-test-d001/manifest.json");
  });

  it("a Reviewer named on the task cannot apply it; a records admin still can", async () => {
    const taskId = await given(v.entryIds.slice(0, 1), w.cat, w.rev.userId);
    await submit(w.cat, taskId, await result(v.entryIds.slice(0, 1)));
    expect(await approve(w.rev, taskId)).toEqual({ ok: false, reason: "not_allowed" });
    expect(await approve(recordsAdmin, taskId)).toEqual({ ok: true });
  });

  it("a Reviewer's own work goes to review too", async () => {
    const taskId = await given(v.entryIds.slice(0, 1), w.rev);
    expect(await submit(w.rev, taskId, await result(v.entryIds.slice(0, 1)))).toEqual({ ok: true });
    expect((await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, taskId))!.state).toBe("in_review");
  });

  it("a records admin with the Reviewer standing has their own work applied at submission", async () => {
    const taskId = await given(v.entryIds.slice(0, 2), recordsAdminReviewer);
    expect(await submit(recordsAdminReviewer, taskId, await result(v.entryIds.slice(0, 2)))).toEqual({ ok: true });
    expect(await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, taskId)).toMatchObject({ state: "done", reviewRequired: false });
    expect(await n("SELECT count(*) AS n FROM changelog WHERE task_id = ? AND user_id = ? AND reviewed_by IS NULL", taskId, recordsAdminReviewer.userId)).toBe(2);
  });

  it("refuses the approval when an entry changed after submission, and the task stays in review", async () => {
    const taskId = await given(v.entryIds.slice(0, 2), w.cat);
    await submit(w.cat, taskId, await result(v.entryIds.slice(0, 2)));
    await env.DB.prepare("UPDATE entries SET title = 'Corregido', updated_at = 50 WHERE id = ?").bind(v.entryIds[1]).run();
    expect(await approve(recordsAdmin, taskId)).toEqual({ ok: false, reason: "record_changed", detail: `changed:${v.entryIds[1]}` });
    expect((await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, taskId))!.state).toBe("in_review");
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(0);
  });

  it("refuses a result naming an entry the task does not cover, or a code twice", async () => {
    const taskId = await given(v.entryIds.slice(0, 2), w.cat);
    expect(await submit(w.cat, taskId, await result([v.entryIds[0], v.entryIds[3]]))).toEqual({ ok: false, reason: "invalid_result" });
    const twice = await result(v.entryIds.slice(0, 2));
    twice.entries[1].referenceCode = twice.entries[0].referenceCode;
    expect(await submit(w.cat, taskId, twice)).toEqual({ ok: false, reason: "invalid_result" });
  });

  it("is withdrawn when a resegmentation deletes an entry it covers", async () => {
    const taskId = await given(v.entryIds.slice(0, 2), w.cat);
    const kept = (await env.DB.prepare("SELECT * FROM entries WHERE volume_id = ? AND id <> ? ORDER BY position").bind(v.volumeId, v.entryIds[1]).all<Record<string, any>>()).results;
    await saveEntries(
      drizzle(env.DB),
      v.volumeId,
      kept.map((e) => ({ id: e.id, volumeId: v.volumeId, parentId: null, position: e.position, startPage: e.start_page, startY: 0, endPage: e.end_page, endY: null, type: "item", subtype: null, title: e.title, modifiedBy: null })) as any,
    );
    expect((await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, taskId))!.state).toBe("withdrawn");
  });

  it("is withdrawn when the volume is deleted", async () => {
    const taskId = await given(v.entryIds.slice(0, 2), w.cat);
    await forceDeleteVolume(drizzle(env.DB), v.volumeId, DEFAULT_TEST_TENANT_ID);
    expect((await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, taskId))!.state).toBe("withdrawn");
  });

  it("labels the card with the volume and links to the task's page", async () => {
    const taskId = await given(v.entryIds.slice(0, 1), w.cat);
    const kind = TASK_KINDS.get(KIND)!;
    const task = (await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, taskId))!;
    const facts = (await kind.readSubject(ctx(null).db, ctx(null).tenant, { type: "volume", id: v.volumeId }, { task }))!;
    expect(facts.records).toHaveLength(2);
    expect(kind.card(facts, task).href).toBe(`/tareas/${taskId}`);
    const labels = await kind.labelSubjects!(ctx(null).db, DEFAULT_TEST_TENANT_ID, [v.volumeId]);
    expect(labels.get(v.volumeId)!.label).toMatch(/^Volume /);
  });
  it("refuses the approval with record_changed when the parent description goes while it runs", async () => {
    const loose = await seedPromotionVolume({ projectId: w.projectId, count: 1, anchored: false });
    await env.DB.prepare("UPDATE volumes SET description_id = NULL WHERE id = ?").bind(loose.volumeId).run();
    const out = await fileTask(ctx(w.lead), { kind: KIND, projectId: w.projectId, subject: { type: "volume", id: loose.volumeId }, origin: { kind: "person" }, assignTo: w.cat, payload: { entryIds: loose.entryIds } });
    if (!out.ok) throw new Error(out.reason);
    await submit(w.cat, out.taskId, await result(loose.entryIds));
    // The parent is deleted after the approval read it and before its batch runs.
    const racing = drizzle(racingDb(async () => void (await env.DB.prepare("DELETE FROM descriptions WHERE id = ?").bind(loose.parentId).run())));
    const refused = await approveTask({ ...ctx(recordsAdmin), db: racing }, { taskId: out.taskId, expectedWriteId: await writeIdOf(out.taskId) });
    expect(refused).toEqual({ ok: false, reason: "record_changed", detail: "parent_changed" });
    expect((await readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, out.taskId))!.state).toBe("in_review");
    expect(await n("SELECT count(*) AS n FROM entries WHERE description_status = 'promoted'")).toBe(0);
  });

  it("refuses the approval with invalid_result, naming the entry, when an entry's pages match none of the volume's", async () => {
    const taskId = await given(v.entryIds.slice(0, 2), w.cat);
    await submit(w.cat, taskId, await result(v.entryIds.slice(0, 2)));
    await env.DB.prepare("DELETE FROM volume_pages WHERE volume_id = ? AND position = 2").bind(v.volumeId).run();
    expect(await approve(recordsAdmin, taskId)).toEqual({ ok: false, reason: "invalid_result", detail: `no_pages:${v.entryIds[1]}` });
  });

  it("writes one stored manifest per description in the approval's batch", async () => {
    const taskId = await given(v.entryIds.slice(0, 2), w.cat);
    await submit(w.cat, taskId, await result(v.entryIds.slice(0, 2)));
    await approve(recordsAdmin, taskId);
    const rows = (await env.DB.prepare("SELECT object_key FROM pending_manifests ORDER BY object_key").all<{ object_key: string }>()).results;
    expect(rows.map((r) => r.object_key)).toEqual(["iiif/co-test-d001/manifest.json", "iiif/co-test-d002/manifest.json"]);
  });
  it("refuses filing when the project no longer holds the volume", async () => {
    await env.DB.prepare("DELETE FROM project_volumes WHERE project_id = ? AND volume_id = ?").bind(w.projectId, v.volumeId).run();
    expect(await file(v.entryIds.slice(0, 1), w.cat)).toEqual({ ok: false, reason: "subject_state" });
  });

  it("refuses the approval when an entry's fields changed under the same timestamp", async () => {
    const taskId = await given(v.entryIds.slice(0, 1), w.cat);
    await submit(w.cat, taskId, await result(v.entryIds.slice(0, 1)));
    await env.DB.prepare("UPDATE entries SET title = 'Otro título' WHERE id = ?").bind(v.entryIds[0]).run();
    expect(await approve(recordsAdmin, taskId)).toEqual({ ok: false, reason: "record_changed", detail: `changed:${v.entryIds[0]}` });
  });

  it("refuses the approval with invalid_result, naming the entry, when an entry is too large to write", async () => {
    const taskId = await given(v.entryIds.slice(0, 1), w.cat);
    await env.DB.prepare("UPDATE entries SET scope_content = ? WHERE id = ?").bind("x".repeat(1_600_000), v.entryIds[0]).run();
    await submit(w.cat, taskId, await result(v.entryIds.slice(0, 1)));
    expect(await approve(recordsAdmin, taskId)).toEqual({ ok: false, reason: "invalid_result", detail: `entry_too_large:${v.entryIds[0]}` });
  });
});

// @version v0.12.0
