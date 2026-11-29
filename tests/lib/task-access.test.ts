/**
 * Tests — the access a task gives to records
 *
 * This suite pins `taskAccess` and `requireTaskAccess` from
 * `app/lib/tasks/access.server.ts` against workerd's D1. A fixture kind
 * on an entry covers the entry with `work` and its volume's description
 * with `read`, as a description task will. It pins that a volunteer
 * reaches only the records their open tasks cover, and loses that
 * access when the task is done, withdrawn, released or given to someone
 * else; that the named reviewer reviews while the task is in review and
 * the doer then only reads; and that a task of another tenant gives
 * nothing.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { fixtureKind } from "../helpers/task-kinds";
import { buildRegistry } from "../../app/lib/tasks/registry.server";
import { approveTask, assignTask, fileTask, releaseTask, submitTask, withdrawTask } from "../../app/lib/tasks/envelope.server";
import { requireTaskAccess, taskAccess } from "../../app/lib/tasks/access.server";
import type { TaskActor } from "../../app/lib/tasks/contract";
import { db, envCtx, seedTaskWorld, writeIdOf, type TaskWorld } from "../helpers/task-envelope";
import { makeTenantContext } from "../helpers/context";

const entryKind = (volDesc: () => string) =>
  fixtureKind({
    kind: "records.fixture-entry",
    subjectTypes: ["entry"],
    async readSubject(_db, _tenant, ref) {
      return {
        ref,
        scope: "workspace",
        volumeDescriptionId: null,
        records: [
          { type: "entry", id: ref.id, access: "work" },
          { type: "volume_description", id: volDesc(), access: "read" },
        ],
        label: ref.id,
      };
    },
    async onApply() {
      return [];
    },
  });

describe("task access to records", () => {
  let w: TaskWorld;
  const kinds = buildRegistry([entryKind(() => w.volDesc)]);
  const entryA = "entry-a";
  const entryB = "entry-b";
  const tenantOf = (id = DEFAULT_TEST_TENANT_ID, volunteersEnabled = true) => makeTenantContext({ id, workSystemEnabled: true, volunteersEnabled });
  const access = (who: TaskActor, type: string, id: string, tenantId = DEFAULT_TEST_TENANT_ID, volunteersEnabled = true) =>
    taskAccess(db(), tenantOf(tenantId, volunteersEnabled), who, { type, id });

  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
  });

  async function given(doer: TaskActor, entryId = entryA): Promise<string> {
    const out = await fileTask(envCtx(w.lead, { kinds }), {
      kind: "records.fixture-entry",
      projectId: w.projectId,
      subject: { type: "entry", id: entryId },
      origin: { kind: "person" },
      assignTo: doer,
    });
    if (!out.ok) throw new Error(out.reason);
    return out.taskId;
  }
  const submit = async (doer: TaskActor, taskId: string) => submitTask(envCtx(doer, { kinds }), { taskId, result: { text: "Hecho" }, expectedWriteId: await writeIdOf(taskId) });

  it("the doer of an open task works on its subject and reads its volume", async () => {
    await given(w.vol);
    expect(await access(w.vol, "entry", entryA)).toBe("work");
    expect(await access(w.vol, "volume_description", w.volDesc)).toBe("read");
  });

  it("a record no task of theirs covers is none, and requireTaskAccess 404s", async () => {
    await given(w.vol);
    await given(w.cat, entryB);
    expect(await access(w.vol, "entry", entryB)).toBe("none");
    expect(await access(w.vol, "description", entryA)).toBe("none");
    await expect(requireTaskAccess(db(), tenantOf(), w.vol, { type: "entry", id: entryB }, "read")).rejects.toMatchObject({ status: 404 });
    expect(await requireTaskAccess(db(), tenantOf(), w.vol, { type: "entry", id: entryA }, "work")).toBe("work");
  });

  it("access ends when the task is done, withdrawn, released or given to someone else", async () => {
    const ends: Record<string, (taskId: string) => Promise<unknown>> = {
      done: async (taskId) => {
        await submit(w.vol, taskId);
        return approveTask(envCtx(w.rev, { kinds }), { taskId, expectedWriteId: await writeIdOf(taskId) });
      },
      withdrawn: async (taskId) => withdrawTask(envCtx(w.lead, { kinds }), { taskId, note: "Ya no", expectedWriteId: await writeIdOf(taskId) }),
      released: async (taskId) => releaseTask(envCtx(w.vol, { kinds }), { taskId, expectedWriteId: await writeIdOf(taskId) }),
      reassigned: async (taskId) => assignTask(envCtx(w.lead, { kinds }), { taskId, to: w.cat, expectedWriteId: await writeIdOf(taskId) }),
    };
    for (const [end, act] of Object.entries(ends)) {
      const entryId = `entry-${end}`;
      const taskId = await given(w.vol, entryId);
      expect(await access(w.vol, "entry", entryId), end).toBe("work");
      expect(await act(taskId), end).toEqual({ ok: true });
      expect(await access(w.vol, "entry", entryId), end).toBe("none");
      expect(await access(w.vol, "volume_description", w.volDesc), end).toBe("none");
    }
    expect(await access(w.cat, "entry", "entry-reassigned")).toBe("work");
  });

  it("the named reviewer reviews while the task is in review, and the doer only reads", async () => {
    const out = await fileTask(envCtx(w.lead, { kinds }), {
      kind: "records.fixture-entry",
      projectId: w.projectId,
      subject: { type: "entry", id: entryA },
      origin: { kind: "person" },
      assignTo: w.vol,
      reviewerId: w.rev.userId,
    });
    if (!out.ok) throw new Error(out.reason);
    expect(await access(w.rev, "entry", entryA)).toBe("none");
    await submit(w.vol, out.taskId);
    expect(await access(w.rev, "entry", entryA)).toBe("review");
    expect(await access(w.rev, "volume_description", w.volDesc)).toBe("read");
    expect(await access(w.vol, "entry", entryA)).toBe("read");
    expect(await access(w.rev2, "entry", entryA)).toBe("none");
  });

  it("a volunteer's task grants them nothing with the volunteers switch off; a cataloguer's still does", async () => {
    await given(w.vol);
    await given(w.cat, entryB);
    expect(await access(w.vol, "entry", entryA, DEFAULT_TEST_TENANT_ID, false)).toBe("none");
    expect(await access(w.vol, "volume_description", w.volDesc, DEFAULT_TEST_TENANT_ID, false)).toBe("none");
    await expect(requireTaskAccess(db(), tenantOf(DEFAULT_TEST_TENANT_ID, false), w.vol, { type: "entry", id: entryA }, "read")).rejects.toMatchObject({ status: 404 });
    expect(await access(w.cat, "entry", entryB, DEFAULT_TEST_TENANT_ID, false)).toBe("work");
  });

  it("a task of another tenant grants nothing here", async () => {
    await given(w.vol);
    expect(await access(w.vol, "entry", entryA, SECOND_TEST_TENANT_ID)).toBe("none");
  });

  it("read access does not pass a requirement of work", async () => {
    await given(w.vol);
    await expect(requireTaskAccess(db(), tenantOf(), w.vol, { type: "volume_description", id: w.volDesc }, "work")).rejects.toMatchObject({ status: 403 });
    expect(await requireTaskAccess(db(), tenantOf(), w.vol, { type: "volume_description", id: w.volDesc }, "read")).toBe("read");
  });
});

// @version v0.10.0
