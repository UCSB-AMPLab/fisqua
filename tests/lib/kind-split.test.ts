/**
 * Tests — the split task
 *
 * This suite drives `authorities.split`
 * (`app/lib/tasks/kinds/duplicate.server.ts`) through the envelope
 * against workerd's D1. It pins that:
 *
 *   - a split task is filed on one record, submitted with the split
 *     page's choices, and applied on approval: the sibling record is made
 *     and every journal row names the task;
 *   - a split is applied only by an authorities admin, a workspace admin
 *     or, on a shared record, a steward: a Reviewer without the role goes
 *     to review and cannot approve one;
 *   - a split that does not fit the record (a field left unassigned) is
 *     refused at submission, and one whose record was saved since is
 *     refused at approval with the task left in review;
 *   - a release needs a note, and a record holds one open split task.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { storeAccess } from "../helpers/auth";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestEntity } from "../helpers/entities";
import { envCtx, seedTaskWorld, writeIdOf, type TaskWorld } from "../helpers/task-envelope";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { approveTask, assignTask, fileTask, readTask, releaseTask, submitTask } from "../../app/lib/tasks/envelope.server";
import type { TaskActor } from "../../app/lib/tasks/contract";

const KIND = "authorities.split";
const ctx = (a: TaskActor | null) => envCtx(a, { kinds: TASK_KINDS, tenant: { authoritiesEnabled: true } });
const count = async (sql: string, ...binds: unknown[]) => (await env.DB.prepare(sql).bind(...binds).first<{ n: number }>())!.n;

describe("splits as tasks", () => {
  let w: TaskWorld;
  let a: string;
  let authAdmin: TaskActor;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
    await env.DB.prepare("UPDATE tenants SET entity_code_prefix = 'ne' WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID).run();
    a = (await createTestEntity({ entityCode: "ne-aaaa01", displayName: "Diego Holguín" })).id;
    await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID, a).run();
    authAdmin = await storeAccess({ ...w.rev2, areaAdmin: new Set(["authorities"]) });
  });

  const version = async () => (await env.DB.prepare("SELECT updated_at AS v FROM entities WHERE id = ?").bind(a).first<{ v: number }>())!.v;
  const split = async (over: Record<string, unknown> = {}) => ({
    reason: "Two men of one name",
    nameA: "Diego Holguín (1580)",
    nameB: "Diego Holguín (1620)",
    choices: { datesOfExistence: "original", history: "both", wikidataId: "original", viafId: "new", dbeId: "original" },
    linkIds: [],
    updatedAt: await version(),
    ...over,
  });
  async function file(by: TaskActor = w.lead) {
    const out = await fileTask(ctx(by), { kind: KIND, projectId: w.projectId, subject: { type: "entity", id: a }, origin: { kind: "person" } });
    if (!out.ok) throw new Error(JSON.stringify(out));
    return out.taskId;
  }
  const assign = async (taskId: string, to: TaskActor) => assignTask(ctx(w.lead), { taskId, to, expectedWriteId: await writeIdOf(taskId) });
  const submit = async (taskId: string, by: TaskActor, result: unknown) => submitTask(ctx(by), { taskId, result, expectedWriteId: await writeIdOf(taskId) });
  const approve = async (taskId: string, by: TaskActor) => approveTask(ctx(by), { taskId, expectedWriteId: await writeIdOf(taskId) });
  const task = (id: string) => readTask(ctx(null).db, DEFAULT_TEST_TENANT_ID, id);
  const siblings = () => count("SELECT COUNT(*) AS n FROM entities WHERE display_name = 'Diego Holguín (1620)'");

  it("applies the doer's split on approval, every journal row naming the task", async () => {
    const taskId = await file();
    await assign(taskId, w.cat);
    expect(await submit(taskId, w.cat, await split())).toEqual({ ok: true });
    expect(await siblings()).toBe(0);
    expect(await approve(taskId, authAdmin)).toEqual({ ok: true });
    expect(await siblings()).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM changelog WHERE task_id IS NOT ?", taskId)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM changelog WHERE task_id = ? AND user_id = ?", taskId, w.cat.userId)).toBeGreaterThan(0);
  });

  it("is refused while the workspace has no prefix for codes, and stays in review", async () => {
    const taskId = await file();
    await assign(taskId, w.cat);
    expect(await submit(taskId, w.cat, await split())).toEqual({ ok: true });
    await env.DB.prepare("UPDATE tenants SET entity_code_prefix = NULL WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID).run();
    expect(await approve(taskId, authAdmin)).toEqual({ ok: false, reason: "no_code_prefix" });
    expect(await task(taskId)).toMatchObject({ state: "in_review" });
    expect(await siblings()).toBe(0);
  });

  it("keeps a split for the authorities role", async () => {
    const taskId = await file();
    await assign(taskId, w.rev);
    expect(await submit(taskId, w.rev, await split())).toEqual({ ok: true });
    expect(await task(taskId)).toMatchObject({ state: "in_review" });
    expect(await approve(taskId, w.rev2)).toEqual({ ok: false, reason: "not_allowed" });
    expect(await approve(taskId, authAdmin)).toEqual({ ok: true });
  });

  it("refuses a split that does not fit at submission, and one on a record saved since at approval", async () => {
    const taskId = await file();
    await assign(taskId, w.cat);
    expect(await submit(taskId, w.cat, await split({ choices: { datesOfExistence: "original" } }))).toEqual({ ok: false, reason: "invalid_result" });
    expect(await submit(taskId, w.cat, await split())).toEqual({ ok: true });
    await env.DB.prepare("UPDATE entities SET updated_at = updated_at + 7 WHERE id = ?").bind(a).run();
    expect(await approve(taskId, authAdmin)).toMatchObject({ ok: false, reason: "record_changed" });
    expect(await task(taskId)).toMatchObject({ state: "in_review" });
    expect(await siblings()).toBe(0);
  });

  it("refuses at approval a split whose chosen description link is gone, and makes no sibling", async () => {
    const link = async (descriptionId: string, role: string) => {
      const id = crypto.randomUUID();
      await env.DB.prepare("INSERT INTO description_entities (id, description_id, entity_id, role, sequence, created_at) VALUES (?, ?, ?, ?, 0, 1)").bind(id, descriptionId, a, role).run();
      return id;
    };
    const kept = await link(w.descId, "creator");
    const gone = await link(w.descB, "creator");
    const taskId = await file();
    await assign(taskId, w.cat);
    expect(await submit(taskId, w.cat, await split({ linkIds: [kept, gone] }))).toEqual({ ok: true });
    // Another editor removes one of the chosen links while the split waits for review.
    await env.DB.prepare("DELETE FROM description_entities WHERE id = ?").bind(gone).run();
    expect(await approve(taskId, authAdmin)).toMatchObject({ ok: false, reason: "record_changed" });
    expect(await siblings()).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM description_entities WHERE id = ? AND entity_id = ?", kept, a)).toBe(1);
  });

  it("refuses in the batch a split whose chosen description link goes between the read and the write", async () => {
    const { composeSplit } = await import("../../app/lib/authority-split.server");
    const id = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO description_entities (id, description_id, entity_id, role, sequence, created_at) VALUES (?, ?, ?, 'creator', 0, 1)").bind(id, w.descId, a).run();
    const db = ctx(null).db;
    const tenant = (await import("../helpers/context")).makeTenantContext({ id: DEFAULT_TEST_TENANT_ID, authoritiesEnabled: true } as any);
    const out = await composeSplit(db, {
      tenant,
      gate: { kind: "actor", actor: authAdmin } as any,
      recordType: "entity",
      sourceId: a,
      input: { ...(await split({ linkIds: [id] })), entryLinkIds: [], force: false } as any,
      now: Date.now(),
    });
    if (!out.ok) throw new Error(JSON.stringify(out));
    await env.DB.prepare("DELETE FROM description_entities WHERE id = ?").bind(id).run();
    const err = await db.batch(out.items as any).then(() => null, (e: unknown) => e);
    expect(err).not.toBeNull();
    expect(await out.diagnose(err)).toMatchObject({ error: "conflict" });
    expect(await siblings()).toBe(0);
  });

  it("needs a note to release, and holds one open split per record", async () => {
    const taskId = await file();
    await assign(taskId, w.cat);
    expect(await releaseTask(ctx(w.cat), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "note_required" });
    expect(await fileTask(ctx(w.lead), { kind: KIND, projectId: w.projectId, subject: { type: "entity", id: a }, origin: { kind: "person" } })).toEqual({ ok: false, reason: "subject_has_task" });
  });
});

// @version v0.12.0
