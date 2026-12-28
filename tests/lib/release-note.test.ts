/**
 * Tests — a release that requires a note
 *
 * This suite pins the contract member `releaseNote: "required"`: the
 * envelope's `releaseTask` refuses a release back to the backlog
 * without a note (`note_required`) for a kind that sets it, whether the
 * doer or the person who assigned the task releases it, and stores the
 * note on the `released` event; a kind that does not set it still takes
 * a release with no note. The four query kinds set it.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { applyMigrations, cleanDatabase } from "../helpers/db";
import { envCtx, eventsOf, seedTaskWorld, writeIdOf, type TaskWorld } from "../helpers/task-envelope";
import { fixtureKind } from "../helpers/task-kinds";
import { buildRegistry, TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { fileTask, releaseTask } from "../../app/lib/tasks/envelope.server";
import type { TaskActor } from "../../app/lib/tasks/contract";
import { QUERY_TASK_KINDS } from "../../app/lib/tasks/kinds/query.server";

const kinds = buildRegistry([fixtureKind({ releaseNote: "required" }), fixtureKind({ kind: "records.fixture-free" })]);

describe("a release that requires a note", () => {
  let w: TaskWorld;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
  });

  async function given(kind: string, to: TaskActor): Promise<string> {
    const out = await fileTask(envCtx(w.lead, { kinds }), { kind, projectId: w.projectId, subject: { type: "description", id: w.descId }, origin: { kind: "person" }, assignTo: to });
    if (!out.ok) throw new Error(out.reason);
    return out.taskId;
  }
  const release = async (by: TaskActor, taskId: string, note?: string) =>
    releaseTask(envCtx(by, { kinds }), { taskId, note, expectedWriteId: await writeIdOf(taskId) });

  it("refuses the doer's release without a note, and takes it with one", async () => {
    const taskId = await given("records.fixture-note", w.cat);
    expect(await release(w.cat, taskId)).toEqual({ ok: false, reason: "note_required" });
    expect(await release(w.cat, taskId, "  ")).toEqual({ ok: false, reason: "note_required" });
    expect(await release(w.cat, taskId, "I cannot read this hand")).toEqual({ ok: true });
    expect((await eventsOf(taskId)).at(-1)).toMatchObject({ event: "released", note: "I cannot read this hand", toState: "backlog" });
  });

  it("refuses the assigner's release without a note too", async () => {
    const taskId = await given("records.fixture-note", w.cat);
    expect(await release(w.lead, taskId)).toEqual({ ok: false, reason: "note_required" });
    expect(await release(w.lead, taskId, "Back to the backlog")).toEqual({ ok: true });
  });

  it("takes a release without a note for a kind that does not require one", async () => {
    const taskId = await given("records.fixture-free", w.cat);
    expect(await release(w.cat, taskId)).toEqual({ ok: true });
  });

  it("is set on the four query kinds", () => {
    for (const k of QUERY_TASK_KINDS) expect(TASK_KINDS.get(k)?.releaseNote, k).toBe("required");
  });
});

// @version v0.12.0
