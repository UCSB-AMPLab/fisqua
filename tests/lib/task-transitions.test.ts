/**
 * Tests — doing and reviewing tasks
 *
 * This suite pins the second half of `app/lib/tasks/envelope.server.ts`
 * against workerd's D1, with the fixture kinds of
 * `tests/helpers/task-kinds.ts`: a cataloguer's submission waits for
 * review with its result held and the subject unchanged; approval
 * applies the result with journal rows that name the task, the doer and
 * the approver; a Reviewer's own submission goes in at once with no
 * reviewer; work on federation scope goes to the stewards; a send-back
 * returns the same task to its doer and files no task; an edit keeps the
 * doer's result; and a move that does not hold, or whose hook fails,
 * writes nothing.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import { env } from "cloudflare:test";
import { storeAccess } from "../helpers/auth";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { fixtureAfterKind, fixtureKind, setFixtureDone } from "../helpers/task-kinds";
import { buildRegistry, type KindRegistry } from "../../app/lib/tasks/registry.server";
import {
  approveTask,
  assignTask,
  fileTask,
  readTask,
  releaseTask,
  sendBackTask,
  withdrawTask,
  setReviewer,
  startTask,
  submitTask,
} from "../../app/lib/tasks/envelope.server";
import type { TaskActor } from "../../app/lib/tasks/contract";
import { count, db, description, envCtx, eventsOf, journalForRecord, seedTaskWorld, writeIdOf, type TaskWorld } from "../helpers/task-envelope";

const probe = sqliteTable("probe", { id: text("id").primaryKey() });

describe("doing and reviewing tasks", () => {
  let w: TaskWorld;
  beforeAll(async () => {
    await applyMigrations();
    await env.DB.prepare("CREATE TABLE IF NOT EXISTS probe (id TEXT PRIMARY KEY NOT NULL)").run();
  });
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
  });

  const read = (taskId: string) => readTask(db(), DEFAULT_TEST_TENANT_ID, taskId);
  /** Files a fixture-note task on `descId` and gives it to `doer`. */
  async function given(doer: TaskActor, opts: { descId?: string; kinds?: KindRegistry; kind?: string } = {}): Promise<string> {
    const out = await fileTask(envCtx(w.lead, { kinds: opts.kinds }), {
      kind: opts.kind ?? "records.fixture-note",
      projectId: w.projectId,
      subject: { type: "description", id: opts.descId ?? w.descId },
      origin: { kind: "person" },
      assignTo: doer,
    });
    if (!out.ok) throw new Error(out.reason);
    return out.taskId;
  }
  const submit = async (doer: TaskActor, taskId: string, text = "Escritura de venta", kinds?: KindRegistry) =>
    submitTask(envCtx(doer, { kinds }), { taskId, result: { text }, expectedWriteId: await writeIdOf(taskId) });
  const approve = async (reviewer: TaskActor, taskId: string, over: { editedResult?: unknown; note?: string; kinds?: KindRegistry } = {}) =>
    approveTask(envCtx(reviewer, { kinds: over.kinds }), { taskId, editedResult: over.editedResult, note: over.note, expectedWriteId: await writeIdOf(taskId) });

  it("a cataloguer's submission goes to review with the result held; the description is unchanged", async () => {
    const taskId = await given(w.cat);
    expect(await submit(w.cat, taskId)).toEqual({ ok: true });
    expect(await read(taskId)).toMatchObject({ state: "in_review", reviewRequired: true, reviewerPool: null, reviewOutcome: null, result: '{"text":"Escritura de venta"}' });
    expect((await description(w.descId)).scopeContent).toBe("Antes");
    expect(await journalForRecord(w.descId)).toEqual([]);
    expect((await eventsOf(taskId)).at(-1)).toMatchObject({ event: "submitted", actorUserId: w.cat.userId, result: '{"text":"Escritura de venta"}' });
  });

  it("only the doer starts and submits", async () => {
    const taskId = await given(w.cat);
    expect(await startTask(envCtx(w.cat2), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "not_allowed" });
    expect(await startTask(envCtx(w.cat), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await read(taskId)).toMatchObject({ state: "in_progress" });
    expect(await submit(w.cat2, taskId)).toEqual({ ok: false, reason: "not_allowed" });
  });

  it("approval applies the result and writes a journal row naming the task, with the doer as user", async () => {
    const taskId = await given(w.cat);
    await submit(w.cat, taskId);
    expect(await approve(w.rev, taskId)).toEqual({ ok: true });
    expect((await description(w.descId)).scopeContent).toBe("Escritura de venta");
    expect(await journalForRecord(w.descId)).toEqual([
      expect.objectContaining({ kind: "update", taskId, userId: w.cat.userId, reviewedBy: w.rev.userId, runId: null }),
    ]);
    const task = await read(taskId);
    expect(task).toMatchObject({ state: "done", reviewOutcome: "approved", reviewerId: w.rev.userId });
    expect(task!.closedAt).not.toBeNull();
    expect((await eventsOf(taskId)).at(-1)).toMatchObject({ event: "approved", actorUserId: w.rev.userId });
  });

  it("an approved task's journal rows name the approver as reviewed_by, and an edited one's name the editor", async () => {
    const taskA = await given(w.cat, { descId: w.descId });
    const taskB = await given(w.cat, { descId: w.descB });
    await submit(w.cat, taskA);
    await submit(w.cat, taskB);
    expect(await approve(w.rev, taskA)).toEqual({ ok: true });
    expect(await approve(w.rev2, taskB, { editedResult: { text: "Escritura de compraventa" }, note: "Es una compraventa" })).toEqual({ ok: true });
    const rowsA = await journalForRecord(w.descId);
    const rowsB = await journalForRecord(w.descB);
    expect(rowsA).toHaveLength(1);
    expect(rowsB).toHaveLength(1);
    for (const row of rowsA) expect(row).toMatchObject({ taskId: taskA, userId: w.cat.userId, reviewedBy: w.rev.userId });
    for (const row of rowsB) expect(row).toMatchObject({ taskId: taskB, userId: w.cat.userId, reviewedBy: w.rev2.userId });
  });

  it("a Reviewer's own submission goes in at once, journalled with the task and no reviewer", async () => {
    const taskId = await given(w.rev);
    expect(await submit(w.rev, taskId)).toEqual({ ok: true });
    const task = await read(taskId);
    expect(task).toMatchObject({ state: "done", reviewRequired: false, reviewOutcome: null });
    expect(task!.closedAt).not.toBeNull();
    expect((await description(w.descId)).scopeContent).toBe("Escritura de venta");
    expect(await journalForRecord(w.descId)).toEqual([expect.objectContaining({ taskId, userId: w.rev.userId, reviewedBy: null })]);
  });

  it("a submission on a federation-scope subject goes to the steward pool, and only a steward approves it", async () => {
    const kinds = buildRegistry([fixtureKind({ scope: "federation" })]);
    const taskId = await given(w.rev, { kinds });
    expect(await submit(w.rev, taskId, "Escritura de venta", kinds)).toEqual({ ok: true });
    expect(await read(taskId)).toMatchObject({ state: "in_review", reviewerPool: "federation_stewards", reviewerId: null });
    expect(await approve(w.memberAdminReviewer, taskId, { kinds })).toEqual({ ok: false, reason: "steward_required" });
    expect(await approve(w.rev2, taskId, { kinds })).toEqual({ ok: false, reason: "steward_required" });
    expect(await approve(w.steward, taskId, { kinds })).toEqual({ ok: true });
    expect(await read(taskId)).toMatchObject({ state: "done", reviewerId: w.steward.userId, reviewerPool: null });
    expect(await journalForRecord(w.descId)).toEqual([expect.objectContaining({ taskId, userId: w.rev.userId, reviewedBy: w.steward.userId })]);
  });

  it("a steward who claims federation review leaves the task needing a steward: a lead cannot name themself and approve", async () => {
    const kinds = buildRegistry([fixtureKind({ scope: "federation" })]);
    const taskId = await given(w.cat, { kinds });
    await submit(w.cat, taskId, "Escritura de venta", kinds);
    expect(await read(taskId)).toMatchObject({ stewardRequired: true, reviewerPool: "federation_stewards" });
    expect(await setReviewer(envCtx(w.steward, { kinds }), { taskId, reviewerId: w.steward.userId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await read(taskId)).toMatchObject({ stewardRequired: true, reviewerId: w.steward.userId, reviewerPool: null });
    expect(await setReviewer(envCtx(w.lead, { kinds }), { taskId, reviewerId: w.lead.userId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "steward_required" });
    expect(await setReviewer(envCtx(w.lead, { kinds }), { taskId, reviewerId: w.rev.userId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "steward_required" });
    expect(await approve(w.lead, taskId, { kinds })).toEqual({ ok: false, reason: "steward_required" });
    expect((await description(w.descId)).scopeContent).toBe("Antes");
    expect(await approve(w.steward, taskId, { kinds })).toEqual({ ok: true });
  });

  it("a task that needs a steward refuses approval by a non-steward named reviewer", async () => {
    const kinds = buildRegistry([fixtureKind({ scope: "federation" })]);
    const taskId = await given(w.cat, { kinds });
    await submit(w.cat, taskId, "Escritura de venta", kinds);
    // Even a row whose reviewer was named by other means: the requirement lives on the task.
    await env.DB.prepare("UPDATE tasks SET reviewer_id = ?, reviewer_pool = NULL WHERE id = ?").bind(w.rev.userId, taskId).run();
    expect(await approve(w.rev, taskId, { kinds })).toEqual({ ok: false, reason: "steward_required" });
    expect(await sendBackTask(envCtx(w.rev, { kinds }), { taskId, note: "No", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "steward_required" });
  });

  it("a workspace task does not need a steward", async () => {
    const taskId = await given(w.cat);
    await submit(w.cat, taskId);
    expect(await read(taskId)).toMatchObject({ stewardRequired: false });
  });

  it("a submission for the pool clears a named reviewer, who may not be a steward", async () => {
    const kinds = buildRegistry([fixtureKind({ scope: "federation" })]);
    const taskId = await given(w.cat, { kinds });
    await setReviewer(envCtx(w.lead, { kinds }), { taskId, reviewerId: w.rev.userId, expectedWriteId: await writeIdOf(taskId) });
    expect(await read(taskId)).toMatchObject({ reviewerId: w.rev.userId });
    await submit(w.cat, taskId, "Escritura de venta", kinds);
    expect(await read(taskId)).toMatchObject({ reviewerPool: "federation_stewards", reviewerId: null });
    expect(await approve(w.rev, taskId, { kinds })).toEqual({ ok: false, reason: "steward_required" });
  });

  it("the doer cannot approve their own task", async () => {
    const taskId = await given(w.cat);
    await submit(w.cat, taskId);
    expect(await approve(w.cat, taskId)).toEqual({ ok: false, reason: "not_allowed" });
    expect(await approve(w.cat2, taskId)).toEqual({ ok: false, reason: "not_allowed" });
  });

  it("with a named reviewer, only that reviewer approves", async () => {
    const taskId = await given(w.cat);
    await setReviewer(envCtx(w.lead), { taskId, reviewerId: w.rev.userId, expectedWriteId: await writeIdOf(taskId) });
    await submit(w.cat, taskId);
    expect(await approve(w.rev2, taskId)).toEqual({ ok: false, reason: "not_allowed" });
    expect(await approve(w.rev, taskId)).toEqual({ ok: true });
  });

  it("send-back returns the same task to its doer with the reviewer's note, and the subject is unchanged", async () => {
    const taskId = await given(w.cat);
    await submit(w.cat, taskId);
    const tasksBefore = await count("tasks");
    expect(await sendBackTask(envCtx(w.rev), { taskId, note: " ", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "note_required" });
    expect(await sendBackTask(envCtx(w.rev), { taskId, note: "Falta la fecha", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await read(taskId)).toMatchObject({ state: "sent_back", reviewOutcome: "sent_back", assigneeId: w.cat.userId });
    expect((await eventsOf(taskId)).at(-1)).toMatchObject({ event: "sent_back", actorUserId: w.rev.userId, note: "Falta la fecha" });
    expect(await count("tasks")).toBe(tasksBefore);
    expect((await description(w.descId)).scopeContent).toBe("Antes");
    expect(await journalForRecord(w.descId)).toEqual([]);
    // The doer works on it again and resubmits the same task.
    expect(await startTask(envCtx(w.cat), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await submit(w.cat, taskId, "Escritura de venta, 1620")).toEqual({ ok: true });
    expect(await read(taskId)).toMatchObject({ state: "in_review", reviewOutcome: null, result: '{"text":"Escritura de venta, 1620"}' });
  });

  it("send-back composes the kind's onSendBack statements with no reviewer on the journal", async () => {
    let journal: unknown;
    const kinds = buildRegistry([
      fixtureKind({
        async onSendBack(_db, ctx) {
          journal = ctx.journal;
          return [];
        },
      }),
    ]);
    const taskId = await given(w.cat, { kinds });
    await submit(w.cat, taskId, "Escritura", kinds);
    expect(await sendBackTask(envCtx(w.rev, { kinds }), { taskId, note: "Falta la fecha", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(journal).toMatchObject({ taskId, userId: w.cat.userId, reviewedBy: null });
  });

  it("an edit on approval keeps the doer's result in the submitted event and applies the reviewer's", async () => {
    const taskId = await given(w.cat);
    await submit(w.cat, taskId);
    expect(await approve(w.rev, taskId, { editedResult: { text: "Escritura de compraventa" } })).toEqual({ ok: false, reason: "note_required" });
    expect(await approve(w.rev, taskId, { editedResult: { text: "Escritura de compraventa" }, note: "Es una compraventa" })).toEqual({ ok: true });
    const events = await eventsOf(taskId);
    expect(events.find((e) => e.event === "submitted")!.result).toBe('{"text":"Escritura de venta"}');
    expect(events.find((e) => e.event === "edited")).toMatchObject({ result: '{"text":"Escritura de compraventa"}', note: "Es una compraventa" });
    expect((await description(w.descId)).scopeContent).toBe("Escritura de compraventa");
    expect(await read(taskId)).toMatchObject({ reviewOutcome: "edited", result: '{"text":"Escritura de compraventa"}' });
  });

  it("an invalid result is refused; a review-after kind that is not done is refused", async () => {
    const taskId = await given(w.cat);
    expect(await submitTask(envCtx(w.cat), { taskId, result: { text: "" }, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "invalid_result" });
    await submit(w.cat, taskId);
    expect(await approve(w.rev, taskId, { editedResult: { words: 1 }, note: "x" })).toEqual({ ok: false, reason: "invalid_result" });

    const after = await given(w.cat, { kind: "records.fixture-check", descId: w.descB });
    setFixtureDone(w.descB, false);
    expect(await submitTask(envCtx(w.cat), { taskId: after, expectedWriteId: await writeIdOf(after) })).toEqual({ ok: false, reason: "not_done" });
    setFixtureDone(w.descB, true);
    expect(await submitTask(envCtx(w.cat), { taskId: after, expectedWriteId: await writeIdOf(after) })).toEqual({ ok: true });
    expect(await read(after)).toMatchObject({ state: "in_review", result: null });
    expect(await approve(w.rev, after)).toEqual({ ok: true });
    setFixtureDone(w.descB, false);
  });

  it("a transition against a stale write_id writes nothing: no task change, no event, no subject change, no journal row", async () => {
    const taskId = await given(w.cat);
    await submit(w.cat, taskId);
    const stale = await writeIdOf(taskId);
    expect(await approve(w.rev, taskId)).toEqual({ ok: true });
    const eventsAfter = (await eventsOf(taskId)).length;
    const out = await approveTask(envCtx(w.rev2), { taskId, expectedWriteId: stale });
    expect(out).toEqual({ ok: false, reason: "changed" });
    expect(await journalForRecord(w.descId)).toHaveLength(1);
    expect((await eventsOf(taskId)).length).toBe(eventsAfter);
    expect(await read(taskId)).toMatchObject({ reviewerId: w.rev.userId });
  });

  it("a move raced by another write at the same write_id writes nothing, hook statements included", async () => {
    const taskId = await given(w.cat);
    await submit(w.cat, taskId);
    const ctx = envCtx(w.rev);
    // Another request moves the task between this request's read and its batch.
    const raced = buildRegistry([
      fixtureKind({
        async onApply(d, hc) {
          await env.DB.prepare("UPDATE tasks SET write_id = 'other' WHERE id = ?").bind(taskId).run();
          return fixtureKind().onApply(d, hc);
        },
      }),
    ]);
    expect(await approveTask({ ...ctx, kinds: raced }, { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "changed" });
    expect(await read(taskId)).toMatchObject({ state: "in_review", writeId: "other" });
    expect((await description(w.descId)).scopeContent).toBe("Antes");
    expect(await journalForRecord(w.descId)).toEqual([]);
    expect((await eventsOf(taskId)).at(-1)).toMatchObject({ event: "submitted" });
  });

  it("when a hook statement fails, D1 keeps neither the task's move nor its event", async () => {
    const failing = buildRegistry([fixtureKind({ onApply: async (d) => [d.insert(probe).values({ id: null as unknown as string })] })]);
    const taskId = await given(w.cat, { kinds: failing });
    await submit(w.cat, taskId, "Escritura", failing);
    await expect(approve(w.rev, taskId, { kinds: failing })).rejects.toThrow();
    expect(await read(taskId)).toMatchObject({ state: "in_review" });
    expect((await eventsOf(taskId)).at(-1)).toMatchObject({ event: "submitted" });
  });

  it("a closed task cannot be moved again", async () => {
    const taskId = await given(w.cat);
    await submit(w.cat, taskId);
    await approve(w.rev, taskId);
    expect(await sendBackTask(envCtx(w.rev), { taskId, note: "x", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "changed" });
    expect(await assignTask(envCtx(w.lead), { taskId, to: w.cat2, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "changed" });
  });

  it("a Reviewer names themself on an in-review task with no reviewer; nobody names the doer", async () => {
    const taskId = await given(w.cat);
    await submit(w.cat, taskId);
    expect(await setReviewer(envCtx(w.cat2), { taskId, reviewerId: w.cat2.userId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "not_allowed" });
    expect(await setReviewer(envCtx(w.lead), { taskId, reviewerId: w.cat.userId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "self_review" });
    expect(await setReviewer(envCtx(w.rev), { taskId, reviewerId: w.rev.userId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await read(taskId)).toMatchObject({ reviewerId: w.rev.userId });
    expect((await eventsOf(taskId)).at(-1)).toMatchObject({ event: "reviewer_set", namedUserId: w.rev.userId });
  });

  it("a review-after kind's task done at submission applies with no result", async () => {
    const kinds = buildRegistry([fixtureAfterKind()]);
    const taskId = await given(w.rev, { kinds, kind: "records.fixture-check" });
    setFixtureDone(w.descId, true);
    expect(await submitTask(envCtx(w.rev, { kinds }), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await read(taskId)).toMatchObject({ state: "done", reviewRequired: false, result: null });
    setFixtureDone(w.descId, false);
  });

  it("a task whose kind's module is switched off can be neither submitted nor approved", async () => {
    const kinds = buildRegistry([fixtureKind({ requires: ["authorities"] })]);
    const on = { kinds, tenant: { authoritiesEnabled: true } };
    const off = { kinds, tenant: { authoritiesEnabled: false } };
    const out = await fileTask(envCtx(w.lead, on), { kind: "records.fixture-note", projectId: w.projectId, subject: { type: "description", id: w.descId }, origin: { kind: "person" }, assignTo: w.cat });
    if (!out.ok) throw new Error(out.reason);
    const taskId = out.taskId;
    expect(await submitTask(envCtx(w.cat, off), { taskId, result: { text: "Escritura" }, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "kind_unavailable" });
    expect(await submitTask(envCtx(w.cat, on), { taskId, result: { text: "Escritura" }, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await approveTask(envCtx(w.rev, off), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "kind_unavailable" });
    expect(await read(taskId)).toMatchObject({ state: "in_review" });
    expect((await description(w.descId)).scopeContent).toBe("Antes");
  });

  it("with the volunteers switch off, a volunteer's task refuses their moves, and a lead can still release it", async () => {
    const taskId = await given(w.vol);
    const off = { tenant: { volunteersEnabled: false } };
    expect(await startTask(envCtx(w.vol, off), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "volunteers_off" });
    expect(await submitTask(envCtx(w.vol, off), { taskId, result: { text: "Escritura" }, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "volunteers_off" });
    expect(await releaseTask(envCtx(w.vol, off), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "volunteers_off" });
    expect(await read(taskId)).toMatchObject({ state: "assigned", assigneeId: w.vol.userId });
    expect(await releaseTask(envCtx(w.lead, off), { taskId, note: "Sin voluntariado", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await read(taskId)).toMatchObject({ state: "backlog", assigneeId: null });
  });

  it("with the volunteers switch off, a volunteer named as reviewer cannot review; another named reviewer can", async () => {
    const taskId = await given(w.cat);
    await setReviewer(envCtx(w.lead), { taskId, reviewerId: w.vol.userId, expectedWriteId: await writeIdOf(taskId) });
    await submit(w.cat, taskId);
    const off = { tenant: { volunteersEnabled: false } };
    expect(await approveTask(envCtx(w.vol, off), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "volunteers_off" });
    expect(await approveTask(envCtx(w.vol, off), { taskId, editedResult: { text: "Otra" }, note: "Corrijo", expectedWriteId: await writeIdOf(taskId) })).toEqual({
      ok: false,
      reason: "volunteers_off",
    });
    expect(await sendBackTask(envCtx(w.vol, off), { taskId, note: "Falta la fecha", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "volunteers_off" });
    expect((await description(w.descId)).scopeContent).toBe("Antes");
    expect(await setReviewer(envCtx(w.lead, off), { taskId, reviewerId: w.rev.userId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await approveTask(envCtx(w.rev, off), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
  });

  it("with the volunteers switch off, a volunteer who leads the project still releases, reassigns and withdraws their own task, but cannot start it", async () => {
    const volLead = await storeAccess<TaskActor>({ ...w.vol, leadOf: new Set([w.projectId]) });
    const off = { tenant: { volunteersEnabled: false } };
    const released = await given(volLead, { descId: w.descId });
    expect(await startTask(envCtx(volLead, off), { taskId: released, expectedWriteId: await writeIdOf(released) })).toEqual({ ok: false, reason: "volunteers_off" });
    expect(await releaseTask(envCtx(volLead, off), { taskId: released, expectedWriteId: await writeIdOf(released) })).toEqual({ ok: true });
    const reassigned = await given(volLead, { descId: w.descB });
    expect(await assignTask(envCtx(volLead, off), { taskId: reassigned, to: w.cat, expectedWriteId: await writeIdOf(reassigned) })).toEqual({ ok: true });
    expect(await read(reassigned)).toMatchObject({ assigneeId: w.cat.userId });
    const withdrawn = await given(volLead, { descId: w.volDesc });
    expect(await withdrawTask(envCtx(volLead, off), { taskId: withdrawn, note: "Ya no", expectedWriteId: await writeIdOf(withdrawn) })).toEqual({ ok: true });
  });

  it("none of the moves runs with the work system off", async () => {
    const taskId = await given(w.cat);
    expect(await submitTask(envCtx(w.cat, { tenant: { workSystemEnabled: false } }), { taskId, result: { text: "x" }, expectedWriteId: await writeIdOf(taskId) })).toEqual({
      ok: false,
      reason: "capability_off",
    });
  });
});

// @version v0.12.0
