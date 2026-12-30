/**
 * Tests — the task envelope's notifications
 *
 * This suite pins which moves of `app/lib/tasks/envelope.server.ts`
 * write notification rows, against workerd's D1 with the fixture kinds
 * of `tests/helpers/task-kinds.ts`. Filing with an assignee, assigning,
 * submitting for review, naming a reviewer on a task in review,
 * approving and sending back each notify; a take, a submission applied
 * without review, releasing, withdrawing, starting, naming a reviewer
 * before submission and a refused move write nothing; and a move whose
 * notification cannot be written still succeeds. Each move tells the
 * people it set, even when a later move has changed the task before
 * its notification is written, and a reviewer of another workspace with
 * no grant into the task's is told nothing.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import {
  approveTask,
  assignTask,
  fileTask,
  readTask,
  releaseTask,
  sendBackTask,
  setReviewer,
  startTask,
  submitTask,
  withdrawTask,
} from "../../app/lib/tasks/envelope.server";
import type { TaskActor } from "../../app/lib/tasks/contract";
import { count, db, envCtx, seedTaskWorld, writeIdOf, type TaskWorld } from "../helpers/task-envelope";

type Row = Record<string, unknown>;

const rowsFor = async (userId: string) =>
  (
    await env.DB.prepare("SELECT kind, task_id, actor_user_id FROM notification_outbox WHERE user_id = ? ORDER BY created_at, rowid")
      .bind(userId)
      .all<Row>()
  ).results;
const kinds = async (userId: string) => (await rowsFor(userId)).map((r) => r.kind);

describe("the task envelope's notifications", () => {
  let w: TaskWorld;
  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
  });

  async function file(over: { assignTo?: TaskActor; reviewerId?: string; descId?: string } = {}): Promise<string> {
    const out = await fileTask(envCtx(w.lead), {
      kind: "records.fixture-note",
      projectId: w.projectId,
      subject: { type: "description", id: over.descId ?? w.descId },
      origin: { kind: "person" },
      assignTo: over.assignTo,
      reviewerId: over.reviewerId,
    });
    if (!out.ok) throw new Error(out.reason);
    return out.taskId;
  }
  const submit = async (doer: TaskActor, taskId: string) =>
    submitTask(envCtx(doer), { taskId, result: { text: "Escritura de venta" }, expectedWriteId: await writeIdOf(taskId) });

  it("filing with an assignee notifies the assignee once, with the filer as actor", async () => {
    const taskId = await file({ assignTo: w.cat });
    expect(await rowsFor(w.cat.userId)).toEqual([{ kind: "task_assigned", task_id: taskId, actor_user_id: w.lead.userId }]);
    expect(await count("notification_outbox")).toBe(1);
  });

  it("filing to the backlog writes no row; assigning notifies the assignee", async () => {
    const taskId = await file();
    expect(await count("notification_outbox")).toBe(0);
    expect(await assignTask(envCtx(w.lead), { taskId, to: w.cat2, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await rowsFor(w.cat2.userId)).toEqual([{ kind: "task_assigned", task_id: taskId, actor_user_id: w.lead.userId }]);
  });

  it("a take writes no row", async () => {
    const taskId = await file();
    expect(await assignTask(envCtx(w.cat), { taskId, to: w.cat, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await count("notification_outbox")).toBe(0);
  });

  it("submitting for review notifies the named reviewer", async () => {
    const taskId = await file({ assignTo: w.cat, reviewerId: w.rev.userId });
    expect(await submit(w.cat, taskId)).toEqual({ ok: true });
    expect(await kinds(w.rev.userId)).toEqual(["task_in_review"]);
    expect(await rowsFor(w.rev.userId)).toEqual([{ kind: "task_in_review", task_id: taskId, actor_user_id: w.cat.userId }]);
  });

  it("a Reviewer's own work, applied without review, notifies nobody", async () => {
    const taskId = await file({ assignTo: w.rev });
    const before = await count("notification_outbox");
    expect(await submit(w.rev, taskId)).toEqual({ ok: true });
    expect((await readTask(db(), DEFAULT_TEST_TENANT_ID, taskId))!.state).toBe("done");
    expect(await count("notification_outbox")).toBe(before);
  });

  it("approving, with or without changes, notifies the doer once as approved", async () => {
    const plain = await file({ assignTo: w.cat, reviewerId: w.rev.userId });
    await submit(w.cat, plain);
    expect(await approveTask(envCtx(w.rev), { taskId: plain, expectedWriteId: await writeIdOf(plain) })).toEqual({ ok: true });
    expect(await kinds(w.cat.userId)).toEqual(["task_assigned", "task_approved"]);

    const changed = await file({ assignTo: w.cat2, reviewerId: w.rev.userId, descId: w.descB });
    await submit(w.cat2, changed);
    expect(
      await approveTask(envCtx(w.rev), { taskId: changed, editedResult: { text: "Escritura de compraventa" }, note: "Fecha corregida", expectedWriteId: await writeIdOf(changed) }),
    ).toEqual({ ok: true });
    expect(await rowsFor(w.cat2.userId)).toEqual([
      { kind: "task_assigned", task_id: changed, actor_user_id: w.lead.userId },
      { kind: "task_approved", task_id: changed, actor_user_id: w.rev.userId },
    ]);
  });

  it("sending back notifies the doer", async () => {
    const taskId = await file({ assignTo: w.cat, reviewerId: w.rev.userId });
    await submit(w.cat, taskId);
    expect(await sendBackTask(envCtx(w.rev), { taskId, note: "Falta la fecha", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await rowsFor(w.cat.userId)).toEqual([
      { kind: "task_assigned", task_id: taskId, actor_user_id: w.lead.userId },
      { kind: "task_sent_back", task_id: taskId, actor_user_id: w.rev.userId },
    ]);
  });

  it("naming a reviewer on a task in review notifies that reviewer; a reviewer claiming it hears nothing", async () => {
    const taskId = await file({ assignTo: w.cat });
    await submit(w.cat, taskId);
    expect(await setReviewer(envCtx(w.lead), { taskId, reviewerId: w.rev2.userId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await rowsFor(w.rev2.userId)).toEqual([{ kind: "task_in_review", task_id: taskId, actor_user_id: w.lead.userId }]);

    const other = await file({ assignTo: w.cat2, descId: w.descB });
    await submit(w.cat2, other);
    const before = await count("notification_outbox");
    expect(await setReviewer(envCtx(w.rev), { taskId: other, reviewerId: w.rev.userId, expectedWriteId: await writeIdOf(other) })).toEqual({ ok: true });
    expect(await count("notification_outbox")).toBe(before);
  });

  it("releasing, withdrawing, starting and naming a reviewer before submission write no row", async () => {
    const taskId = await file({ assignTo: w.cat });
    const before = await count("notification_outbox");
    expect(await startTask(envCtx(w.cat), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await setReviewer(envCtx(w.lead), { taskId, reviewerId: w.rev.userId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await releaseTask(envCtx(w.lead), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await withdrawTask(envCtx(w.lead), { taskId, note: "Ya no hace falta", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await count("notification_outbox")).toBe(before);
  });

  it("a refused move (stale write id) writes no row", async () => {
    const taskId = await file({ assignTo: w.cat, reviewerId: w.rev.userId });
    const stale = await writeIdOf(taskId);
    await submit(w.cat, taskId);
    const before = await count("notification_outbox");
    expect(await approveTask(envCtx(w.rev), { taskId, expectedWriteId: stale })).toEqual({ ok: false, reason: "changed" });
    expect(await count("notification_outbox")).toBe(before);
  });

  it("a reassignment that lands before the first move's notification leaves each assignee their own event", async () => {
    const taskId = await file();
    let raced = false;
    const real = db();
    // A database whose first batch, once committed, lets a second request reassign the task
    // before the first move goes on to write its notification.
    const racing = new Proxy(real, {
      get(target, prop) {
        if (prop === "batch") {
          return async (...args: Parameters<typeof real.batch>) => {
            const out = await target.batch(...args);
            if (!raced) {
              raced = true;
              expect(await assignTask(envCtx(w.lead), { taskId, to: w.cat2, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
            }
            return out;
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    expect(await assignTask({ ...envCtx(w.lead), db: racing }, { taskId, to: w.cat, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(raced).toBe(true);
    expect(await rowsFor(w.cat.userId)).toEqual([{ kind: "task_assigned", task_id: taskId, actor_user_id: w.lead.userId }]);
    expect(await rowsFor(w.cat2.userId)).toEqual([{ kind: "task_assigned", task_id: taskId, actor_user_id: w.lead.userId }]);
  });

  it("a person of another workspace with no grant into the task's is not named its reviewer, and is told nothing; a grant-holder is both", async () => {
    const outsider = (await createTestUser({ tenantId: SECOND_TEST_TENANT_ID, name: "outsider" })).id;
    const taskId = await file({ assignTo: w.cat });
    await submit(w.cat, taskId);
    // A standing left from an earlier grant: the person no longer reaches the workspace.
    await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, 'reviewer', 1)").bind(DEFAULT_TEST_TENANT_ID, outsider).run();
    expect(await setReviewer(envCtx(w.lead), { taskId, reviewerId: outsider, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: false, reason: "not_allowed" });
    expect(await rowsFor(outsider)).toEqual([]);
    expect(await setReviewer(envCtx(w.lead), { taskId, reviewerId: w.steward.userId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await rowsFor(w.steward.userId)).toEqual([{ kind: "task_in_review", task_id: taskId, actor_user_id: w.lead.userId }]);
  });

  it("a move whose notification fails still succeeds", async () => {
    const taskId = await file({ assignTo: w.cat, reviewerId: w.rev.userId });
    await submit(w.cat, taskId);
    await env.DB.exec("ALTER TABLE notification_outbox RENAME TO notification_outbox_away");
    try {
      expect(await approveTask(envCtx(w.rev), { taskId, expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
      expect((await readTask(db(), DEFAULT_TEST_TENANT_ID, taskId))!.state).toBe("done");
    } finally {
      await env.DB.exec("ALTER TABLE notification_outbox_away RENAME TO notification_outbox");
    }
  });
});

// @version v0.12.0
