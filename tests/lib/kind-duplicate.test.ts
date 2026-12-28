/**
 * Tests — the possible-duplicate task
 *
 * This suite drives `authorities.duplicate-pair`
 * (`app/lib/tasks/kinds/duplicate.server.ts`) through the envelope
 * against workerd's D1. It pins that:
 *
 *   - a pair task is filed on two records, covers both for work, and is
 *     assigned, submitted and approved for each answer: "merge" merges the
 *     records (the doer's survivor kept, the journal naming the task),
 *     "apart" writes the `separate` op, "unsure" writes nothing; no answer
 *     writes a decision row;
 *   - a merge is applied only by an authorities admin, a workspace admin
 *     or, on shared records, a steward: a Reviewer without the
 *     authorities role who answers "merge" goes to review and cannot
 *     approve a merge, but approves "apart"; a Reviewer with the role has
 *     their own merge applied;
 *   - a pair of shared records goes to the stewards' pool, and a steward
 *     approves the merge;
 *   - a merge refused at approval (a citation removed since) is a refusal
 *     with its reason, and the task stays in review; one refused for the
 *     entries linked to the records keeps the refusal's code and count,
 *     and names no entry;
 *   - a merge is refused (`already_ruled`) when the pair was ruled "keep
 *     both" after the task was filed, and the task stays in review;
 *   - an approved "keep both" withdraws the pair's other open tasks across
 *     the federation, with the note "Ruled keep both elsewhere";
 *   - a release needs a note; a pair holds one open task per workspace;
 *   - a merge needs a survivor from the pair and evidence, and "can't
 *     tell yet" a note.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { storeAccess } from "../helpers/auth";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { seedEntry, seedProject, seedVolume } from "../helpers/project-volumes";
import { entryLinkRefusalFromDetail } from "../../app/lib/entry-link-merge-refusal";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { envCtx, recordsOf, seedTaskWorld, writeIdOf, type TaskWorld } from "../helpers/task-envelope";
import { evidenceFor } from "../helpers/merge-evidence";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { approveTask, assignTask, fileTask, readTask, releaseTask, submitTask } from "../../app/lib/tasks/envelope.server";
import { pairKey } from "../../app/lib/authority-duplicates.server";
import type { TaskActor } from "../../app/lib/tasks/contract";
import { cardsForTasks } from "../../app/lib/tasks/board.server";

const KIND = "authorities.duplicate-pair";
const ctx = (a: TaskActor | null) => envCtx(a, { kinds: TASK_KINDS, tenant: { authoritiesEnabled: true } });
const own = (id: string) => env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID, id).run();
const count = async (sql: string, ...binds: unknown[]) => (await env.DB.prepare(sql).bind(...binds).first<{ n: number }>())!.n;

describe("possible duplicates as tasks", () => {
  let w: TaskWorld;
  let a: string;
  let b: string;
  let authAdmin: TaskActor;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
    a = (await createTestEntity({ entityCode: "ne-aaaa01", displayName: "Diego Holguín" })).id;
    b = (await createTestEntity({ entityCode: "ne-bbbb01", displayName: "Diego Olguín" })).id;
    await own(a);
    await own(b);
    authAdmin = await storeAccess({ ...w.rev2, areaAdmin: new Set(["authorities"]) });
  });

  async function file(by: TaskActor = w.lead, x = a, y = b, type = "entity-pair") {
    const out = await fileTask(ctx(by), { kind: KIND, projectId: w.projectId, subject: { type, id: pairKey(x, y) }, origin: { kind: "person" } });
    if (!out.ok) throw new Error(JSON.stringify(out));
    return out.taskId;
  }
  const assign = async (taskId: string, to: TaskActor) => assignTask(ctx(w.lead), { taskId, to, expectedWriteId: await writeIdOf(taskId) });
  const submit = async (taskId: string, by: TaskActor, result: unknown, note?: string) =>
    submitTask(ctx(by), { taskId, result, note, expectedWriteId: await writeIdOf(taskId) });
  const approve = async (taskId: string, by: TaskActor) => approveTask(ctx(by), { taskId, expectedWriteId: await writeIdOf(taskId) });
  const task = (id: string) => readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, id);
  const merged = () => count("SELECT COUNT(*) AS n FROM entities WHERE merged_into IS NOT NULL");
  const mergeAnswer = async (survivor = a, loser = b) => ({ answer: "merge", survivorId: survivor, evidence: await evidenceFor(loser, survivor), note: "Same notary, same years" });

  it("files a pair covering both records, and merges on approval with the doer's survivor", async () => {
    const taskId = await file();
    expect(await task(taskId)).toMatchObject({ kind: KIND, subjectType: "entity-pair", subjectId: pairKey(a, b), state: "backlog" });
    expect((await recordsOf(taskId)).sort((x, y) => x.recordId.localeCompare(y.recordId))).toEqual(
      [a, b].sort().map((id) => ({ recordType: "entity", recordId: id, access: "work" })),
    );
    await assign(taskId, w.cat);
    expect(await submit(taskId, w.cat, await mergeAnswer(b, a))).toEqual({ ok: true });
    expect(await task(taskId)).toMatchObject({ state: "in_review" });
    expect(await merged()).toBe(0);
    expect(await approve(taskId, authAdmin)).toEqual({ ok: true });
    expect(await task(taskId)).toMatchObject({ state: "done", reviewOutcome: "approved" });
    expect(await count("SELECT COUNT(*) AS n FROM entities WHERE id = ? AND merged_into = ?", a, b)).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM changelog WHERE record_id = ? AND task_id = ? AND user_id = ? AND reviewed_by = ?", a, taskId, w.cat.userId, authAdmin.userId)).toBeGreaterThan(0);
    expect(await count("SELECT COUNT(*) AS n FROM pending_decisions")).toBe(0);
  });

  it("keeps both on an approved 'apart', and writes nothing on 'unsure'", async () => {
    const apart = await file();
    await assign(apart, w.cat);
    expect(await submit(apart, w.cat, { answer: "apart", note: "Different fathers" })).toEqual({ ok: true });
    expect(await approve(apart, w.rev)).toEqual({ ok: true });
    const op = await env.DB.prepare("SELECT operation, detail FROM authority_operations").first<{ operation: string; detail: string }>();
    expect(op!.operation).toBe("separate");
    expect(JSON.parse(op!.detail).taskId).toBe(apart);

    const c = (await createTestEntity({ entityCode: "ne-cccc01" })).id;
    await own(c);
    const unsure = await file(w.lead, a, c);
    await assign(unsure, w.cat);
    expect(await submit(unsure, w.cat, { answer: "unsure" })).toEqual({ ok: false, reason: "invalid_result" });
    expect(await submit(unsure, w.cat, { answer: "unsure", note: "A will of 1612 would settle it" })).toEqual({ ok: true });
    expect(await approve(unsure, w.rev)).toEqual({ ok: true });
    expect(await count("SELECT COUNT(*) AS n FROM authority_operations")).toBe(1);
    expect(await merged()).toBe(0);
  });

  it("keeps a merge for the authorities role: a Reviewer without it goes to review and cannot approve one", async () => {
    const taskId = await file();
    await assign(taskId, w.rev);
    expect(await submit(taskId, w.rev, await mergeAnswer())).toEqual({ ok: true });
    expect(await task(taskId)).toMatchObject({ state: "in_review", reviewRequired: true });
    expect(await approve(taskId, w.rev2)).toEqual({ ok: false, reason: "not_allowed" });
    expect(await approve(taskId, { ...w.memberAdminReviewer })).toEqual({ ok: true });
    expect(await merged()).toBe(1);
  });

  it("applies a merge by a Reviewer with the authorities role without review", async () => {
    const taskId = await file();
    await assign(taskId, authAdmin);
    expect(await submit(taskId, authAdmin, await mergeAnswer())).toEqual({ ok: true });
    expect(await task(taskId)).toMatchObject({ state: "done", reviewRequired: false });
    expect(await merged()).toBe(1);
  });

  it("sends a shared pair to the stewards, and a steward approves the merge", async () => {
    const c = (await createTestEntity({ entityCode: "ne-cccc01" })).id;
    const d = (await createTestEntity({ entityCode: "ne-dddd01" })).id;
    const taskId = await file(w.lead, c, d);
    await assign(taskId, authAdmin);
    expect(await submit(taskId, authAdmin, await mergeAnswer(c, d))).toEqual({ ok: true });
    expect(await task(taskId)).toMatchObject({ state: "in_review", reviewerPool: "federation_stewards", stewardRequired: true });
    expect(await approve(taskId, w.memberAdminReviewer)).toEqual({ ok: false, reason: "steward_required" });
    expect(await approve(taskId, { ...w.steward, tenantId: DEFAULT_TEST_TENANT_ID })).toEqual({ ok: true });
    expect(await count("SELECT COUNT(*) AS n FROM entities WHERE id = ? AND merged_into = ?", d, c)).toBe(1);
  });

  it("names the federation's stewards on the card of a pair or split on shared records before submission", async () => {
    const c = (await createTestEntity({ entityCode: "ne-cccc01" })).id;
    const d = (await createTestEntity({ entityCode: "ne-dddd01" })).id;
    const sharedPair = await file(w.lead, c, d);
    const ownPair = await file(w.lead, a, b);
    const split = await fileTask(ctx(w.lead), { kind: "authorities.split", projectId: w.projectId, subject: { type: "entity", id: c }, origin: { kind: "person" } });
    if (!split.ok) throw new Error(JSON.stringify(split));
    const scope = { userId: w.lead.userId, workspaces: [{ id: DEFAULT_TEST_TENANT_ID, slug: "test", name: "Test", origin: "http://test.fisqua.test", current: true, seesAll: true }] };
    const cards = await cardsForTasks(ctx(null).db, scope, [await task(sharedPair), await task(ownPair), await task(split.taskId)].map((t) => t!), { now: Date.now(), kinds: TASK_KINDS });
    expect(cards.map((card) => card.reviewer)).toEqual(["pool", null, "pool"]);
  });

  it("names the stewards only before submission: a task in review or done keeps its own reviewer", async () => {
    const c = (await createTestEntity({ entityCode: "ne-cccc01" })).id;
    const d = (await createTestEntity({ entityCode: "ne-dddd01" })).id;
    const e = (await createTestEntity({ entityCode: "ne-eeee01" })).id;
    const done = await file(w.lead, c, d);
    const inReview = await file(w.lead, c, e);
    await env.DB.prepare("UPDATE tasks SET state = 'done', assignee_id = ?1, assigned_by = ?1, assigned_at = 1, review_required = 0, closed_at = 1 WHERE id = ?2").bind(w.cat.userId, done).run();
    await env.DB.prepare("UPDATE tasks SET state = 'in_review', assignee_id = ?1, assigned_by = ?1, assigned_at = 1, review_required = 1 WHERE id = ?2").bind(w.cat.userId, inReview).run();
    const scope = { userId: w.lead.userId, workspaces: [{ id: DEFAULT_TEST_TENANT_ID, slug: "test", name: "Test", origin: "http://test.fisqua.test", current: true, seesAll: true }] };
    const cards = await cardsForTasks(ctx(null).db, scope, [await task(done), await task(inReview)].map((t) => t!), { now: Date.now(), kinds: TASK_KINDS });
    expect(cards.map((card) => card.reviewer)).toEqual([null, null]);
  });

  it("answers a merge refused at approval with its reason, and leaves the task in review", async () => {
    const taskId = await file();
    await assign(taskId, w.cat);
    await submit(taskId, w.cat, await mergeAnswer());
    await env.DB.prepare("DELETE FROM description_entities WHERE entity_id = ?").bind(b).run();
    const out = await approve(taskId, authAdmin);
    expect(out).toMatchObject({ ok: false, reason: "evidence_refused" });
    expect(await task(taskId)).toMatchObject({ state: "in_review" });
    expect(await merged()).toBe(0);
  });

  it("keeps an entry link refusal's code and count through the approval, without naming the entry", async () => {
    const taskId = await file();
    await assign(taskId, w.cat);
    await submit(taskId, w.cat, await mergeAnswer());
    const other = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO tenants (id, slug, name, kind, descriptive_standard, status, crowdsourcing_enabled, vocabulary_hub_enabled, publish_pipeline_enabled, multi_repository_enabled, authorities_enabled, federation_id, created_at, updated_at) VALUES (?, 'otro', 'Otro archivo', 'tenant', 'isadg', 'active', 1, 1, 0, 0, 1, ?, 1, 1)",
    )
      .bind(other, DEFAULT_TEST_FEDERATION_ID)
      .run();
    const volumeId = await seedVolume({ projectId: w.projectId, referenceCode: "co-test-dup1" });
    const entryId = await seedEntry(volumeId, 0);
    await env.DB.batch([
      env.DB.prepare("UPDATE entries SET title = 'Carta privada' WHERE id = ?").bind(entryId),
      env.DB.prepare("INSERT INTO entry_entities (id, tenant_id, entry_id, entity_id, role, role_note, sequence, attributes, created_at) VALUES (?, ?, ?, ?, 'creator', 'firma', 0, '{}', 1)").bind(crypto.randomUUID(), other, entryId, a),
      env.DB.prepare("INSERT INTO entry_entities (id, tenant_id, entry_id, entity_id, role, role_note, sequence, attributes, created_at) VALUES (?, ?, ?, ?, 'creator', 'rúbrica', 0, '{}', 1)").bind(crypto.randomUUID(), other, entryId, b),
    ]);
    const out = await approve(taskId, authAdmin);
    expect(out).toMatchObject({ ok: false, reason: "link_collision" });
    const detail = (out as { detail?: string }).detail;
    // The other workspace cannot see the survivor, which this workspace owns.
    expect(entryLinkRefusalFromDetail(detail)).toEqual({ code: "not_visible", count: 1 });
    expect(detail).not.toContain("Carta privada");
    expect(await task(taskId)).toMatchObject({ state: "in_review" });
    expect(await merged()).toBe(0);
  });

  it("keeps a collision on an entry the approver cannot open as a count, through the approval", async () => {
    const taskId = await file();
    await assign(taskId, w.cat);
    await submit(taskId, w.cat, await mergeAnswer());
    // An entry of this workspace, in a project the approver is not a member of, is linked to both records in one role, with different notes.
    const volumeId = await seedVolume({ projectId: await seedProject(w.lead.userId), referenceCode: "co-test-dup2" });
    const entryId = await seedEntry(volumeId, 0);
    await env.DB.batch([
      env.DB.prepare("UPDATE entries SET title = 'Carta privada' WHERE id = ?").bind(entryId),
      env.DB.prepare("INSERT INTO entry_entities (id, tenant_id, entry_id, entity_id, role, role_note, sequence, attributes, created_at) VALUES (?, ?, ?, ?, 'creator', 'firma', 0, '{}', 1)").bind(crypto.randomUUID(), DEFAULT_TEST_TENANT_ID, entryId, a),
      env.DB.prepare("INSERT INTO entry_entities (id, tenant_id, entry_id, entity_id, role, role_note, sequence, attributes, created_at) VALUES (?, ?, ?, ?, 'creator', 'rúbrica', 1, '{}', 1)").bind(crypto.randomUUID(), DEFAULT_TEST_TENANT_ID, entryId, b),
    ]);
    const out = await approve(taskId, authAdmin);
    expect(out).toMatchObject({ ok: false, reason: "link_collision" });
    const detail = (out as { detail?: string }).detail;
    expect(entryLinkRefusalFromDetail(detail)).toEqual({ code: "collision", count: 1 });
    expect(detail).not.toContain("Carta privada");
    expect(detail).not.toContain(entryId);
    expect(await task(taskId)).toMatchObject({ state: "in_review" });
    expect(await merged()).toBe(0);
  });

  it("refuses a merge when the pair was ruled keep both after the task was filed", async () => {
    const taskId = await file();
    await assign(taskId, w.cat);
    await submit(taskId, w.cat, await mergeAnswer());
    await env.DB.prepare(
      "INSERT INTO authority_operations (id, federation_id, record_type, operation, source_id, target_id, user_id, detail, created_at) VALUES (?, (SELECT federation_id FROM tenants WHERE id = ?), 'entity', 'separate', ?, ?, ?, '{}', ?)",
    )
      .bind(crypto.randomUUID(), DEFAULT_TEST_TENANT_ID, b, a, w.lead.userId, Date.now() + 1)
      .run();
    expect(await approve(taskId, authAdmin)).toMatchObject({ ok: false, reason: "already_ruled" });
    expect(await task(taskId)).toMatchObject({ state: "in_review" });
    expect(await merged()).toBe(0);
  });

  it("withdraws the pair's other open tasks across the federation when keep both is approved", async () => {
    const OTHER = "2e2e0000-0000-4000-8000-00000000000e";
    await env.DB.prepare(
      "INSERT INTO tenants (id, slug, name, kind, descriptive_standard, status, federation_id, created_at, updated_at) VALUES (?, 'kd-other', 'Other', 'tenant', 'isadg', 'active', (SELECT federation_id FROM tenants WHERE id = ?), 1, 1)",
    )
      .bind(OTHER, DEFAULT_TEST_TENANT_ID)
      .run();
    const otherProject = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, 'P', ?, 1, 1)").bind(otherProject, OTHER, w.lead.userId).run();
    const c = (await createTestEntity({ entityCode: "ne-cccc01" })).id;
    const d = (await createTestEntity({ entityCode: "ne-dddd01" })).id;
    const elsewhere = await fileTask(envCtx(null, { kinds: TASK_KINDS, tenant: { id: OTHER, authoritiesEnabled: true } }), {
      kind: KIND,
      projectId: otherProject,
      subject: { type: "entity-pair", id: pairKey(c, d) },
      origin: { kind: "program", label: "test" },
      originUserId: w.lead.userId,
    });
    if (!elsewhere.ok) throw new Error(JSON.stringify(elsewhere));
    const here = await file(w.lead, c, d);
    await assign(here, authAdmin);
    await submit(here, authAdmin, { answer: "apart", note: "Different fathers" });
    expect(await approve(here, { ...w.steward, tenantId: DEFAULT_TEST_TENANT_ID })).toEqual({ ok: true });
    const row = await env.DB.prepare("SELECT t.state, e.note FROM tasks t LEFT JOIN task_events e ON e.task_id = t.id AND e.event = 'withdrawn' WHERE t.id = ?").bind(elsewhere.taskId).first<{ state: string; note: string }>();
    expect(row).toEqual({ state: "withdrawn", note: "Ruled keep both elsewhere" });
  });

  it("refuses a merge without a survivor from the pair or without evidence", async () => {
    const taskId = await file();
    await assign(taskId, w.cat);
    const outsider = (await createTestEntity({ entityCode: "ne-zzzz01" })).id;
    expect(await submit(taskId, w.cat, { answer: "merge", survivorId: outsider, evidence: await evidenceFor(b, a), note: "" })).toEqual({ ok: false, reason: "invalid_result" });
    expect(await submit(taskId, w.cat, { answer: "merge", survivorId: a, note: "" })).toEqual({ ok: false, reason: "invalid_result" });
  });

  it("needs a note to release, and holds one open task per pair", async () => {
    const taskId = await file();
    await assign(taskId, w.cat);
    expect(await releaseTask(ctx(w.cat), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "note_required" });
    expect(await releaseTask(ctx(w.cat), { taskId, note: "Out of my depth", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    const again = await fileTask(ctx(w.lead), { kind: KIND, projectId: w.projectId, subject: { type: "entity-pair", id: pairKey(b, a) }, origin: { kind: "person" } });
    expect(again).toEqual({ ok: false, reason: "subject_has_task" });
  });

  it("merges a place pair with no evidence", async () => {
    const p = (await createTestPlace({ placeCode: "nl-aaaa01", label: "Tunja" })).id;
    const q = (await createTestPlace({ placeCode: "nl-bbbb01", label: "Tunxa" })).id;
    await env.DB.prepare("UPDATE places SET tenant_id = ? WHERE id IN (?, ?)").bind(DEFAULT_TEST_TENANT_ID, p, q).run();
    const taskId = await file(w.lead, p, q, "place-pair");
    await assign(taskId, w.cat);
    expect(await submit(taskId, w.cat, { answer: "merge", survivorId: p, note: "" })).toEqual({ ok: true });
    expect(await approve(taskId, authAdmin)).toEqual({ ok: true });
    expect(await count("SELECT COUNT(*) AS n FROM places WHERE id = ? AND merged_into = ?", q, p)).toBe(1);
  });

  it("lets a volunteer file a pair only when a task they hold covers both records", async () => {
    const out = await fileTask(ctx(w.vol), { kind: KIND, projectId: w.projectId, subject: { type: "entity-pair", id: pairKey(a, b) }, origin: { kind: "person" } });
    expect(out).toEqual({ ok: false, reason: "not_allowed" });
    const c = (await createTestEntity({ entityCode: "ne-cccc01" })).id;
    await own(c);
    const held = await file(w.lead, a, c);
    await assign(held, w.vol);
    expect(await fileTask(ctx(w.vol), { kind: KIND, projectId: w.projectId, subject: { type: "entity-pair", id: pairKey(a, b) }, origin: { kind: "person" } })).toEqual({ ok: false, reason: "not_allowed" });
    const d = (await createTestEntity({ entityCode: "ne-dddd01" })).id;
    await own(d);
    expect((await fileTask(ctx(w.cat), { kind: KIND, projectId: w.projectId, subject: { type: "entity-pair", id: pairKey(c, d) }, origin: { kind: "person" } })).ok).toBe(true);
  });
});

// @version v0.12.0
