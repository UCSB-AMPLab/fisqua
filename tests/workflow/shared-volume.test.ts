/**
 * Tests — tasks on a volume two projects hold
 *
 * This suite pins, against workerd's D1, the one rule for a volume that
 * projects A and B both hold, with its task filed under A: a person is
 * a member for the subject when they belong to any project that holds
 * the volume, and a card links through the task's project only while
 * that project still holds the volume and the viewer belongs to it,
 * else through a holder the viewer belongs to, else the volume's home.
 *
 *   - a Reviewer who belongs only to B can be named reviewer, and their
 *     card links through B;
 *   - a Reviewer who belongs only to B sees the unnamed task in review,
 *     through B;
 *   - once A gives the volume up, the done task's card links through B.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser, storeAccess } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { holdVolume, seedEntry, seedMember, seedProject, seedVolume } from "../helpers/project-volumes";
import { db, seedTaskRow } from "../helpers/task-envelope";
import type { User } from "../../app/context";
import { loadTaskActor } from "../../app/lib/tasks/actor.server";
import { assignSubject } from "../../app/lib/tasks/assign.server";
import { openTaskFor } from "../../app/lib/tasks/subject-task.server";
import { reviewableBy } from "../../app/lib/tasks/subject-task.server";
import { cardsForTasks, taskCards } from "../../app/lib/tasks/board.server";

const tenant = () => makeTenantContext({ id: T, workSystemEnabled: true });
const projectOf = (href: string | null) => href?.split("/")[2];
const scopeOf = (userId: string, seesAll = false) => ({
  userId,
  workspaces: [{ id: T, slug: "neogranadina", name: "Neogranadina", origin: "https://neogranadina.fisqua.test", current: true, seesAll }],
});
const run = (q: string, ...b: unknown[]) => env.DB.prepare(q).bind(...b).run();

describe("a volume two projects hold", () => {
  let admin: User, catA: User, both: User, revB: User;
  let A: string, B: string, volumeId: string, entryId: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const u = async (standing: User["standing"], isAdmin = false) => {
      const row = await createTestUser();
      return storeAccess(makeUserContext({ id: row.id, email: row.email, standing, isAdmin }));
    };
    admin = await u(null, true);
    catA = await u("cataloguer");
    both = await u("cataloguer");
    revB = await u("reviewer");
    A = await seedProject(admin.id);
    B = await seedProject(admin.id);
    await run("UPDATE projects SET name = 'A' WHERE id = ?", A);
    await run("UPDATE projects SET name = 'B' WHERE id = ?", B);
    await seedMember(A, catA.id, "cataloguer");
    await seedMember(A, both.id, "cataloguer");
    await seedMember(B, both.id, "member");
    await seedMember(B, revB.id, "reviewer");
    volumeId = await seedVolume({ projectId: A, status: "approved" });
    await holdVolume(A, volumeId, 1);
    await holdVolume(B, volumeId, 2);
    entryId = await seedEntry(volumeId, 0, "unassigned");
  });

  it("a Reviewer of B alone can be named on A's task, and their card links through B", async () => {
    const c = { db: db(), tenant: tenant(), actor: await loadTaskActor(db(), tenant(), admin), now: Date.now() };
    expect(await assignSubject(c, { kind: "cataloguing.description", projectId: A, subjectId: entryId, assigneeId: catA.id, reviewerId: revB.id })).toEqual({ ok: true });
    const task = (await openTaskFor(db(), T, "cataloguing.description", { type: "entry", id: entryId }))!;
    expect(task).toMatchObject({ projectId: A, reviewerId: revB.id });
    await run("UPDATE tasks SET state = 'in_review', review_required = 1 WHERE id = ?", task.id);
    const cards = await cardsForTasks(db(), scopeOf(revB.id), await reviewableBy(db(), tenant(), await loadTaskActor(db(), tenant(), revB)), { now: Date.now() });
    expect(cards.map((c) => [c.task.subjectId, projectOf(c.href)])).toEqual([[entryId, B]]);
  });

  it("a Reviewer of B alone sees A's unnamed task in review, through B", async () => {
    await run("UPDATE volumes SET status = 'segmented' WHERE id = ?", volumeId);
    await seedTaskRow({ projectId: A, originUserId: catA.id, kind: "cataloguing.segmentation", subjectType: "volume", subjectId: volumeId, assigneeId: catA.id, state: "in_review", reviewRequired: true });
    const taskId = (await env.DB.prepare("SELECT id FROM tasks WHERE subject_id = ?").bind(volumeId).first<{ id: string }>())!.id;
    await run("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, 'volume', ?, 'work')", taskId, volumeId);
    const cards = await cardsForTasks(db(), scopeOf(revB.id), await reviewableBy(db(), tenant(), await loadTaskActor(db(), tenant(), revB)), { now: Date.now() });
    expect(cards.map((c) => [c.task.subjectId, projectOf(c.href)])).toEqual([[volumeId, B]]);
  });

  it("once A gives the volume up, the done task's card links through B", async () => {
    await seedTaskRow({ projectId: A, originUserId: both.id, kind: "cataloguing.segmentation", subjectType: "volume", subjectId: volumeId, assigneeId: both.id, state: "done", reviewRequired: false, closedAt: 1 });
    await run("DELETE FROM project_volumes WHERE project_id = ? AND volume_id = ?", A, volumeId);
    await run("UPDATE volumes SET project_id = ? WHERE id = ?", B, volumeId);
    const cards = await taskCards(db(), scopeOf(both.id), { assigneeId: both.id, states: ["done"] }, { now: Date.now() });
    expect(cards.map((c) => [c.task.subjectId, projectOf(c.href)])).toEqual([[volumeId, B]]);
  });
});

// @version v0.12.0
