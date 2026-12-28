/**
 * Tests — access asked again as a task's move is written
 *
 * This module deals with access that is taken away between the read a
 * move is allowed on and the batch that writes it. The actor of every
 * move here is built before the change, and `changing` runs a statement
 * just before the first batch of a move, so the change always falls
 * between the two. Each refusal says whose access changed, and the task,
 * its events and the records are as they were.
 *
 * @version v0.12.0
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, SECOND_TEST_FEDERATION_ID } from "../helpers/db";
import { count, envCtx, seedTaskWorld, writeIdOf, type TaskWorld } from "../helpers/task-envelope";
import { approveTask, assignTask, fileTask, fileTasks, setReviewer, startTask, submitTask, takeOverTask, withdrawTask, type EnvelopeContext } from "../../app/lib/tasks/envelope.server";
import type { TaskActor } from "../../app/lib/tasks/contract";

let w: TaskWorld;
beforeAll(applyMigrations);
beforeEach(async () => {
  await cleanDatabase();
  w = await seedTaskWorld();
});
afterEach(cleanDatabase);

const KIND = "records.fixture-note";
const run = (sql: string, ...args: unknown[]) => env.DB.prepare(sql).bind(...args).run();
const noStanding = (id: string) => run("DELETE FROM workspace_standings WHERE user_id = ?", id);

/** The context of a move whose first batch is written after `change`. */
function changing(c: EnvelopeContext, change: () => Promise<unknown>): EnvelopeContext {
  let done = false;
  const db = new Proxy(c.db, {
    get(target, key) {
      if (key !== "batch") {
        const v = Reflect.get(target, key, target);
        return typeof v === "function" ? v.bind(target) : v;
      }
      return async (items: any) => {
        if (!done) {
          done = true;
          await change();
        }
        return target.batch(items);
      };
    },
  });
  return { ...c, db };
}

const as = (a: TaskActor | null) => envCtx(a);

async function filed(over: { to?: TaskActor; reviewerId?: string; subject?: string } = {}): Promise<string> {
  const out = await fileTask(as(w.lead), {
    kind: KIND,
    origin: { kind: "person" },
    projectId: w.projectId,
    subject: { type: "description", id: over.subject ?? w.descId },
    ...(over.to ? { assignTo: { userId: over.to.userId, standing: over.to.standing } } : {}),
    reviewerId: over.reviewerId,
  } as any);
  if (!out.ok) throw new Error(out.reason);
  return out.taskId;
}

const taskRow = (id: string) => env.DB.prepare("SELECT * FROM tasks WHERE id = ?").bind(id).first();

/** Runs a move under a change, and asserts the refusal and that nothing was written. */
async function refusedWith(reason: string, taskId: string, move: () => Promise<{ ok: boolean }>) {
  const before = [await taskRow(taskId), await count("task_events"), await count("changelog")];
  expect(await move()).toMatchObject({ ok: false, reason });
  expect([await taskRow(taskId), await count("task_events"), await count("changelog")]).toEqual(before);
}

describe("the person acting", () => {
  it("files nothing once they no longer lead the project", async () => {
    const c = changing(as(w.lead), () => run("DELETE FROM project_members WHERE user_id = ?", w.lead.userId));
    const out = await fileTask(c, { kind: KIND, origin: { kind: "person" }, projectId: w.projectId, subject: { type: "description", id: w.descId } } as any);
    expect(out).toMatchObject({ ok: false, reason: "access_changed" });
    expect(await count("tasks")).toBe(0);
  });

  it("files none of several once they no longer lead the project", async () => {
    const c = changing(as(w.lead), () => run("DELETE FROM project_members WHERE user_id = ?", w.lead.userId));
    const out = await fileTasks(c, { kind: KIND, origin: { kind: "person" }, projectId: w.projectId, subjects: [w.descId, w.descB].map((id) => ({ type: "description", id })) } as any);
    expect(out).toMatchObject({ ok: false, reason: "access_changed" });
    expect(await count("tasks")).toBe(0);
  });

  it("assigns, takes over and withdraws nothing once they no longer lead the project", async () => {
    const id = await filed({ to: w.cat });
    const gone = () => run("DELETE FROM project_members WHERE user_id = ?", w.lead.userId);
    await startTask(as(w.cat), { taskId: id, expectedWriteId: await writeIdOf(id) } as any);
    const expectedWriteId = await writeIdOf(id);
    await refusedWith("access_changed", id, () => takeOverTask(changing(as(w.lead), gone), { taskId: id, to: { userId: w.cat2.userId, standing: "cataloguer" }, note: "n", expectedWriteId } as any));
    await refusedWith("access_changed", id, () => withdrawTask(as(w.lead), { taskId: id, note: "n", expectedWriteId } as any));
  });

  it("starts and submits nothing once they have no standing", async () => {
    const id = await filed({ to: w.cat });
    await refusedWith("access_changed", id, async () => startTask(changing(as(w.cat), () => noStanding(w.cat.userId)), { taskId: id, expectedWriteId: await writeIdOf(id) } as any));
  });

  it("starts nothing as a volunteer once the workspace takes none", async () => {
    const id = await filed({ to: w.vol });
    const off = () => run("UPDATE tenants SET volunteers_enabled = 0 WHERE id = ?", DEFAULT_TEST_TENANT_ID);
    await refusedWith("access_changed", id, async () => startTask(changing(as(w.vol), off), { taskId: id, expectedWriteId: await writeIdOf(id) } as any));
  });

  it("approves nothing as a steward whose place in the federation ended, or whose workspace moved", async () => {
    const id = await filed({ to: w.cat });
    await startTask(as(w.cat), { taskId: id, expectedWriteId: await writeIdOf(id) } as any);
    const sent = await submitTask(as(w.cat), { taskId: id, result: { text: "x" }, expectedWriteId: await writeIdOf(id) } as any);
    expect(sent.ok).toBe(true);
    const approve = (change: () => Promise<unknown>) => async () => approveTask(changing(as(w.steward), change), { taskId: id, expectedWriteId: await writeIdOf(id) } as any);
    await refusedWith("access_changed", id, approve(() => run("UPDATE tenants SET federation_id = ? WHERE id = ?", SECOND_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID)));
    await run("UPDATE tenants SET federation_id = ? WHERE id = ?", DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID);
    await refusedWith("access_changed", id, approve(() => run("UPDATE federation_memberships SET role = 'member' WHERE user_id = ?", w.steward.userId).catch(() => run("DELETE FROM federation_memberships WHERE user_id = ?", w.steward.userId))));
  });

  it("names no reviewer once their admin role is gone", async () => {
    const id = await filed({ to: w.cat });
    const gone = () => run("UPDATE users SET is_admin = 0 WHERE id = ?", w.memberAdminReviewer.userId);
    await refusedWith("access_changed", id, async () =>
      setReviewer(changing(as(w.memberAdminReviewer), gone), { taskId: id, reviewerId: w.rev.userId, expectedWriteId: await writeIdOf(id) } as any),
    );
  });

  it("is not refused for access they gained", async () => {
    const id = await filed({ to: w.cat });
    const more = () => run("UPDATE users SET is_admin = 1 WHERE id = ?", w.cat.userId);
    expect(await startTask(changing(as(w.cat), more), { taskId: id, expectedWriteId: await writeIdOf(id) } as any)).toMatchObject({ ok: true });
  });
});

describe("the person named", () => {
  it("is given no task once they have no standing", async () => {
    const id = await filed();
    await refusedWith("person_access_changed", id, async () =>
      assignTask(changing(as(w.lead), () => noStanding(w.cat.userId)), { taskId: id, to: { userId: w.cat.userId, standing: "cataloguer" }, expectedWriteId: await writeIdOf(id) } as any),
    );
  });

  it("is not made reviewer once they have no standing", async () => {
    const id = await filed({ to: w.cat });
    await refusedWith("person_access_changed", id, async () =>
      setReviewer(changing(as(w.lead), () => noStanding(w.rev.userId)), { taskId: id, reviewerId: w.rev.userId, expectedWriteId: await writeIdOf(id) } as any),
    );
  });

  it("is no reviewer when only the standing outlived the federation membership", async () => {
    const id = await filed({ to: w.cat });
    const c = as(w.lead);
    await run("DELETE FROM federation_memberships WHERE user_id = ?", w.steward.userId);
    await refusedWith("not_allowed", id, async () => setReviewer(c, { taskId: id, reviewerId: w.steward.userId, expectedWriteId: await writeIdOf(id) } as any));
  });
});

// @version v0.12.0
