/**
 * Tests — reading and name-form queries as tasks
 *
 * This suite drives the four query kinds
 * (`app/lib/tasks/kinds/query.server.ts`) through the envelope against
 * workerd's D1, filed through `fileQuery` (`app/lib/queries/file.server.ts`).
 * It pins that:
 *
 *   - a reading query is filed into the project's backlog with its
 *     payload in `query_tasks`, covers its target's record for work,
 *     and is assigned, submitted, then approved, approved with changes
 *     (a note required) or sent back (a note required); approving
 *     writes nothing to the catalogue;
 *   - a Reviewer's own ruling is applied without review on a
 *     workspace's record, and goes to the stewards' pool on a shared
 *     person, where a steward approves it;
 *   - a ruling that does not fit its query is refused, and so is a
 *     name form applied to a target the query does not have;
 *   - a Cataloguer files on any record of the workspace; a volunteer
 *     only on a record a task they hold covers for work, and never
 *     takes a query from the backlog;
 *   - filing refuses a value that has changed (with the current text),
 *     a passage that occurs twice, targets that mix areas, and crops the
 *     crop check refuses; crops are stored as the check returns them;
 *   - a name-form query over a person and a link to them covers both;
 *   - a query in a project's backlog is given out from Pendientes by the
 *     records area's admin, who leads no project, and taken by a
 *     Cataloguer, with no cataloguing activity row;
 *   - a query keeps the description of the nearest volume any module
 *     holds, which neither changes who has the task nor holds the
 *     description back from being deleted.
 *
 * The crop check is a stub; no manifest is read from the network.
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID } from "../helpers/db";
import { createTestEntity } from "../helpers/entities";
import { envCtx, seedTaskRow, seedTaskWorld, writeIdOf, type TaskWorld } from "../helpers/task-envelope";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { approveTask, assignTask, readTask, sendBackTask, submitTask } from "../../app/lib/tasks/envelope.server";
import { fileQuery } from "../../app/lib/queries/file.server";
import { assignBacklog, takeFromBacklog } from "../../app/lib/tasks/backlog.server";
import { seedMember, seedProject, seedVolume } from "../helpers/project-volumes";
import { recordingD1 } from "../helpers/recording-d1";
import { insertRow } from "../helpers/media-pipeline";
import { deleteDescription } from "../../app/lib/description-delete.server";
import { memberForTaskSql } from "../../app/lib/tasks/subject-holders.server";
import type { TaskActor } from "../../app/lib/tasks/contract";
import type { CropCheck } from "../../app/lib/iiif-crops.server";

const ctx = (a: TaskActor | null) => envCtx(a, { kinds: TASK_KINDS, tenant: { authoritiesEnabled: true } });
const SCOPE = "Venta de tierras de Francisco de Barrajas en Tunja.";

const stubCrops: CropCheck = async (crops) => ({
  problems: [],
  crops: crops.map((c) => ({ ...c, level: 0 as const, imageSize: { width: 3100, height: 4100 }, tiles: [] })),
  notes: [],
});

const crop = {
  manifestUrl: "https://iiif.example.test/m/manifest.json",
  canvasId: "https://iiif.example.test/m/canvas/67",
  imageServiceId: "https://iiif.example.test/img_0067",
  serviceVersion: 3 as const,
  region: { x: 10, y: 20, w: 300, h: 40 },
  label: "Image 67, line 8",
};

describe("queries as tasks", () => {
  let w: TaskWorld;
  let code: string;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
    await env.DB.prepare("UPDATE descriptions SET scope_content = ? WHERE id = ?").bind(SCOPE, w.descId).run();
    code = (await env.DB.prepare("SELECT reference_code AS c FROM descriptions WHERE id = ?").bind(w.descId).first<{ c: string }>())!.c;
  });

  const reading = (over: Record<string, unknown> = {}, target: Record<string, unknown> = {}) => ({
    targets: [{ recordType: "description", id: w.descId, referenceCode: code, field: "scope_content", passage: "Barrajas", currentValue: SCOPE, ...target }],
    evidence: { htr: [{ canvasId: crop.canvasId, imageNumber: 67, lines: { from: 8, to: 8 }, text: "fran.co de barajas" }] },
    filerReading: "Barajas",
    recommendation: { ruling: "keep-uncertain", text: "Barrajas [?]", note: "Either spelling fits." },
    ...over,
  });

  async function raise(by: TaskActor | null, payload: unknown = reading(), queryKind: "reading" | "name-form" = "reading") {
    return fileQuery(ctx(by), {
      queryKind,
      projectId: w.projectId,
      payload,
      origin: by ? { kind: "person" } : { kind: "program", label: "Fisqua (bot)" },
      originUserId: by ? undefined : w.lead.userId,
      cropCheck: stubCrops,
    });
  }
  async function filed(by: TaskActor | null = w.cat, payload: unknown = reading()) {
    const out = await raise(by, payload);
    if (!out.ok) throw new Error(JSON.stringify(out));
    return out.taskId;
  }
  const assign = async (taskId: string, to: TaskActor, by: TaskActor = w.lead) =>
    assignTask(ctx(by), { taskId, to, expectedWriteId: await writeIdOf(taskId) });
  const submit = async (taskId: string, by: TaskActor, result: unknown, note?: string) =>
    submitTask(ctx(by), { taskId, result, note, expectedWriteId: await writeIdOf(taskId) });
  const task = (id: string) => readTask(ctx(null).db, w.cat.tenantId, id);

  it("files a reading into the backlog with its payload, covering the record for work", async () => {
    const taskId = await filed();
    const t = (await task(taskId))!;
    expect(t).toMatchObject({ kind: "records.reading", state: "backlog", subjectType: "description", subjectId: w.descId, assigneeId: null, originUserId: w.cat.userId });
    const row = await env.DB.prepare("SELECT query_kind, area, group_key, payload FROM query_tasks WHERE task_id = ?").bind(taskId).first<Record<string, string>>();
    expect(row).toMatchObject({ query_kind: "reading", area: "records", group_key: null });
    expect(JSON.parse(row!.payload).targets[0].passage).toBe("Barrajas");
    const records = await env.DB.prepare("SELECT record_type, record_id, access FROM task_records WHERE task_id = ?").bind(taskId).all();
    expect(records.results).toEqual([{ record_type: "description", record_id: w.descId, access: "work" }]);
  });

  it("records the nearest volume that any module holds, and keeps the task with the project's members", async () => {
    const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();
    const recorded = async () => (await task(await filed()))!.volumeDescriptionId;
    await run("UPDATE descriptions SET parent_id = ? WHERE id = ?", w.volDesc, w.descId);
    expect(await recorded()).toBeNull();
    const volumeCode = (await env.DB.prepare("SELECT reference_code AS c FROM descriptions WHERE id = ?").bind(w.volDesc).first<{ c: string }>())!.c;
    const object = {
      id: "obj-1", federation_id: DEFAULT_TEST_FEDERATION_ID, tenant_id: w.cat.tenantId, ocfl_id: "co-test/1", reference_code: volumeCode, description_id: w.volDesc,
      unit_kind: "tomo", head_version: 1, inventory_sha256: "a".repeat(64), created_at: 1, updated_at: 1,
    };
    await insertRow("preservation_objects", object);
    expect(await recorded()).toBe(w.volDesc);
    await run("UPDATE preservation_objects SET state = 'withdrawn'");
    expect(await recorded()).toBeNull();
    await insertRow("capture_deliveries", {
      tenant_id: w.cat.tenantId, id: "del-1", route: "file", scanner_id: null, reference_code: volumeCode, pipeline_volume_id: null, body_sha256: "a".repeat(64),
      state: "refused", problems: "[]", answer_status: 422, answer_body: "{}", records: "[]", openings: 0, rejected_records: 0, received_at: 10, seq: 1,
    });
    const taskId = await filed();
    expect((await task(taskId))!.volumeDescriptionId).toBe(w.volDesc);
    // Cataloguing holds no volume for it, so its project's members still have it.
    await seedMember(w.projectId, w.cat2.userId, "cataloguer");
    const mine = await ctx(null).db.all<{ id: string }>(sql`SELECT tasks.id AS id FROM tasks WHERE tasks.id = ${taskId} AND ${memberForTaskSql(w.cat2.userId)}`);
    expect(mine).toEqual([{ id: taskId }]);
    // Nor do they lose it when another project catalogs the volume, whose own members have no part in it.
    const others = await seedProject(w.lead.userId);
    await seedMember(others, w.rev2.userId, "reviewer");
    const catalogued = await seedVolume({ projectId: others, descriptionId: w.volDesc });
    const has = async (id: string, userId: string) => (await ctx(null).db.all(sql`SELECT tasks.id FROM tasks WHERE tasks.id = ${id} AND ${memberForTaskSql(userId)}`)).length === 1;
    expect([await has(taskId, w.cat2.userId), await has(taskId, w.rev2.userId)]).toEqual([true, false]);
    // A capture task on the volume is not its project's members' to review.
    const capture = await seedTaskRow({ projectId: w.projectId, originUserId: w.lead.userId, kind: "capture.qc", subjectType: "delivery", volumeDescriptionId: w.volDesc });
    expect(await has(capture, w.cat2.userId)).toBe(false);
    await run("UPDATE tasks SET volume_description_id = NULL WHERE id = ?", capture);
    await run("DELETE FROM volumes WHERE id = ?", catalogued);
    // Once no preservation object is linked to it, the description can be deleted; the task keeps its record and lets the volume go.
    await run("UPDATE preservation_objects SET description_id = NULL");
    await run("UPDATE descriptions SET child_count = 0, parent_id = NULL");
    expect(await deleteDescription(ctx(null).db, { tenantId: w.cat.tenantId, descriptionId: w.volDesc, userId: w.lead.userId, now: Date.now() })).toEqual({ ok: true });
    expect(await task(taskId)).toMatchObject({ volumeDescriptionId: null, state: "backlog" });
  });

  it("binds only the person in the test a board repeats for each workspace", () => {
    expect(new SQLiteSyncDialect().sqlToQuery(memberForTaskSql("someone")).params).toEqual(["someone", "someone"]);
  });

  it("looks for the volume from the record's ancestors, never through all a module holds", async () => {
    const { db: recorded, statements } = recordingD1();
    expect(await fileQuery({ ...ctx(w.cat), db: drizzle(recorded) }, { queryKind: "reading", projectId: w.projectId, payload: reading(), origin: { kind: "person" }, cropCheck: stubCrops })).toMatchObject({ ok: true });
    const [read] = statements.filter((s) => s.sql.includes("WITH RECURSIVE up") && s.sql.includes("capture_deliveries"));
    const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${read.sql}`).bind(...Array(read.binds).fill(null)).all<{ detail: string }>()).results.map((p) => p.detail);
    expect(plan.filter((p) => /capture_deliveries|SEARCH c /.test(p))).toEqual([expect.stringContaining("(tenant_id=? AND reference_code=?)")]);
    const looked = plan.filter((p) => /^(SEARCH|SCAN) (cd|pipeline_volumes|preservation_objects|volumes)\b/.test(p));
    expect(looked).toHaveLength(4);
    for (const p of looked) expect(p).toMatch(/\((id|description_id=\? AND tenant_id|tenant_id=\? AND description_id|description_id)=\?\)/);
  });

  it("is assigned, submitted, approved; nothing is written to the catalogue", async () => {
    const taskId = await filed();
    expect(await assign(taskId, w.cat2)).toEqual({ ok: true });
    expect(await submit(taskId, w.cat2, { outcome: "keep-uncertain", text: "Barrajas [?]" }, "Reads both ways")).toEqual({ ok: true });
    expect((await task(taskId))!.state).toBe("in_review");
    expect(await approveTask(ctx(w.rev), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    const t = (await task(taskId))!;
    expect(t).toMatchObject({ state: "done", reviewOutcome: "approved", reviewerId: w.rev.userId });
    expect(JSON.parse(t.result!)).toEqual({ outcome: "keep-uncertain", text: "Barrajas [?]" });
    expect((await env.DB.prepare("SELECT scope_content AS s FROM descriptions WHERE id = ?").bind(w.descId).first<{ s: string }>())!.s).toBe(SCOPE);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM changelog").first<{ n: number }>())!.n).toBe(0);
  });

  it("approves with changes only with a note, and sends back only with a note", async () => {
    const taskId = await filed();
    await assign(taskId, w.cat2);
    await submit(taskId, w.cat2, { outcome: "read-as", text: "Barajas" });
    const wid = await writeIdOf(taskId);
    expect(await approveTask(ctx(w.rev), { taskId, editedResult: { outcome: "omit", text: "" }, expectedWriteId: wid })).toEqual({ ok: false, reason: "note_required" });
    expect(await sendBackTask(ctx(w.rev), { taskId, note: " ", expectedWriteId: wid })).toEqual({ ok: false, reason: "note_required" });
    expect(await sendBackTask(ctx(w.rev), { taskId, note: "Look at image 94", expectedWriteId: wid })).toEqual({ ok: true });
    await submit(taskId, w.cat2, { outcome: "read-as", text: "Barajas" });
    expect(await approveTask(ctx(w.rev), { taskId, editedResult: { outcome: "omit", text: "" }, note: "The name is not legible", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    const t = (await task(taskId))!;
    expect(t.reviewOutcome).toBe("edited");
    expect(JSON.parse(t.result!)).toEqual({ outcome: "omit", text: "" });
  });

  it("refuses a ruling that does not fit the query", async () => {
    const taskId = await filed();
    await assign(taskId, w.cat2);
    const dated = { outcome: "read-as", text: "1712", date: { dateStart: "1712", dateEnd: "1712", dateCertainty: null } };
    expect(await submit(taskId, w.cat2, dated)).toEqual({ ok: false, reason: "invalid_result" });
    expect(await submit(taskId, w.cat2, { outcome: "keep-uncertain", text: "Barrajas" })).toEqual({ ok: false, reason: "invalid_result" });
    expect(await submit(taskId, w.cat2, { outcome: "not-settled", note: "Ask the archive" })).toEqual({ ok: true });
  });

  it("applies a Reviewer's own ruling without review on a workspace's record", async () => {
    const taskId = await filed();
    await assign(taskId, w.rev);
    expect(await submit(taskId, w.rev, { outcome: "read-as", text: "Barajas" })).toEqual({ ok: true });
    expect(await task(taskId)).toMatchObject({ state: "done", reviewRequired: false });
  });

  it("sends a Reviewer's ruling on a shared person to the stewards' pool", async () => {
    const entityId = (await createTestEntity({ entityCode: "ne-test9", displayName: "Pedro Gove" })).id;
    const payload = {
      targets: [{ recordType: "entity", id: entityId, referenceCode: "ne-test9", field: "display_name", currentValue: "Pedro Gove" }],
    };
    const out = await raise(w.cat, payload);
    if (!out.ok) throw new Error(JSON.stringify(out));
    expect(out.kind).toBe("authorities.reading");
    await assign(out.taskId, w.rev);
    expect(await submit(out.taskId, w.rev, { outcome: "read-as", text: "Pedro Jovel" })).toEqual({ ok: true });
    expect(await task(out.taskId)).toMatchObject({ state: "in_review", reviewerPool: "federation_stewards", stewardRequired: true });
    expect(await approveTask(ctx(w.rev2), { taskId: out.taskId, expectedWriteId: await writeIdOf(out.taskId) })).toEqual({ ok: false, reason: "steward_required" });
    expect(await approveTask(ctx(w.steward), { taskId: out.taskId, expectedWriteId: await writeIdOf(out.taskId) })).toEqual({ ok: true });
  });

  it("lets a volunteer file only on a record a task they hold covers, and never take from the backlog", async () => {
    expect(await raise(w.vol)).toEqual({ ok: false, reason: "not_allowed" });
    const held = await filed(w.cat);
    expect(await assign(held, w.vol, w.vol)).toEqual({ ok: false, reason: "not_allowed" });
    expect(await assign(held, w.vol)).toEqual({ ok: true });
    const out = await raise(w.vol, reading({}, { passage: "Tunja" }));
    expect(out.ok).toBe(true);
    await env.DB.prepare("UPDATE descriptions SET scope_content = ? WHERE id = ?").bind(SCOPE, w.descB).run();
    const codeB = (await env.DB.prepare("SELECT reference_code AS c FROM descriptions WHERE id = ?").bind(w.descB).first<{ c: string }>())!.c;
    expect(await raise(w.vol, reading({}, { id: w.descB, referenceCode: codeB }))).toEqual({ ok: false, reason: "not_allowed" });
  });

  it("refuses a value that has changed, with the field's current text", async () => {
    await env.DB.prepare("UPDATE descriptions SET scope_content = 'Otra cosa' WHERE id = ?").bind(w.descId).run();
    expect(await raise(w.cat)).toMatchObject({ ok: false, reason: "value_changed", target: 0, currentValue: "Otra cosa" });
  });

  it("refuses a passage that occurs twice, and targets that mix areas", async () => {
    expect(await raise(w.cat, reading({}, { passage: "de" }))).toMatchObject({ ok: false, reason: "passage" });
    const entityId = (await createTestEntity({ entityCode: "ne-test8" })).id;
    const mixed = {
      targets: [
        { recordType: "description", id: w.descId, referenceCode: code, field: "scope_content", currentValue: SCOPE },
        { recordType: "entity", id: entityId, referenceCode: "ne-test8", field: "display_name", currentValue: "Test Entity" },
      ],
    };
    expect(await raise(w.cat, mixed, "name-form")).toMatchObject({ ok: false, reason: "mixed_areas" });
  });

  it("checks the crops and stores them as the check returns them; a refused crop refuses the filing", async () => {
    const withCrops = reading({ evidence: { crops: [crop] } });
    const taskId = await filed(w.cat, withCrops);
    const stored = JSON.parse((await env.DB.prepare("SELECT payload FROM query_tasks WHERE task_id = ?").bind(taskId).first<{ payload: string }>())!.payload);
    expect(stored.evidence.crops[0]).toMatchObject({ level: 0, imageSize: { width: 3100, height: 4100 }, tiles: [] });
    const refusing: CropCheck = async () => ({ problems: ['crop "Image 67, line 8": region runs past the image'], crops: [], notes: [] });
    const out = await fileQuery(ctx(w.cat), { queryKind: "reading", projectId: w.projectId, payload: withCrops, origin: { kind: "person" }, cropCheck: refusing });
    expect(out).toMatchObject({ ok: false, reason: "crops" });
  });

  it("files a name form over a person and a link to them, covering both, and refuses a ruling on a foreign target", async () => {
    const entityId = (await createTestEntity({ entityCode: "ne-test7", displayName: "Pedro Gove" })).id;
    await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(w.cat.tenantId, entityId).run();
    const linkId = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO description_entities (id, description_id, entity_id, role, name_as_recorded, created_at) VALUES (?, ?, ?, 'defendant', 'Pedro Gove', 1)")
      .bind(linkId, w.descId, entityId)
      .run();
    const payload = {
      targets: [
        { recordType: "entity", id: entityId, referenceCode: "ne-test7", field: "display_name", currentValue: "Pedro Gove" },
        { recordType: "entity-link", referenceCode: code, entityCode: "ne-test7", role: "defendant", field: "name_as_recorded", currentValue: "Pedro Gove" },
      ],
      groupKey: "gove",
    };
    const out = await raise(w.cat, payload, "name-form");
    if (!out.ok) throw new Error(JSON.stringify(out));
    expect(out.kind).toBe("authorities.name-form");
    const records = await env.DB.prepare("SELECT record_type, record_id, description_id FROM task_records WHERE task_id = ? ORDER BY record_type").bind(out.taskId).all();
    expect(records.results).toEqual([
      { record_type: "entity", record_id: entityId, description_id: null },
      { record_type: "entity-link", record_id: linkId, description_id: w.descId },
    ]);
    expect((await env.DB.prepare("SELECT group_key FROM query_tasks WHERE task_id = ?").bind(out.taskId).first<{ group_key: string }>())!.group_key).toBe("gove");
    await assign(out.taskId, w.cat2);
    const foreign = { outcome: "name-form", form: "Pedro Jovel", variants: ["Pedro Gove"], appliesTo: [{ recordType: "entity", id: "someone-else", field: "display_name" }] };
    expect(await submit(out.taskId, w.cat2, foreign)).toEqual({ ok: false, reason: "invalid_result" });
    expect(await submit(out.taskId, w.cat2, { ...foreign, appliesTo: "all" })).toEqual({ ok: true });
  });

  it("is given out from the backlog by the records admin, and taken by a Cataloguer", async () => {
    const a = await filed();
    const b = await filed(w.cat, reading({}, { passage: "Tunja" }));
    await seedMember(w.projectId, w.cat2.userId, "cataloguer");
    const recordsAdmin = { ...w.cat, userId: w.rev2.userId, standing: "reviewer" as const, areaAdmin: new Set(["records" as const]) };
    await env.DB.prepare("UPDATE users SET is_records_admin = 1 WHERE id = ?").bind(recordsAdmin.userId).run();
    const byAdmin = { ...ctx(recordsAdmin), actor: recordsAdmin };
    expect(await assignBacklog(byAdmin, { projectId: w.projectId, taskIds: [a], assigneeId: w.cat2.userId, reviewerId: null })).toEqual({ ok: true, assigned: 1, skipped: 0 });
    expect(await task(a)).toMatchObject({ state: "assigned", assigneeId: w.cat2.userId });
    expect(await takeFromBacklog({ ...ctx(w.cat), actor: w.cat }, { projectId: w.projectId, taskId: b })).toEqual({ ok: true });
    expect(await task(b)).toMatchObject({ state: "assigned", assigneeId: w.cat.userId });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM activity_log").first<{ n: number }>())!.n).toBe(0);
  });

  it("files as Fisqua (bot) with no actor", async () => {
    const taskId = await filed(null);
    expect(await task(taskId)).toMatchObject({ originKind: "program", originLabel: "Fisqua (bot)", state: "backlog" });
  });
});

// @version v0.12.0
