/**
 * Tests — My work
 *
 * This suite pins My work (`/mi-trabajo`): a person's tasks grouped by
 * what comes next: To do (assigned or sent back, a sent-back task with
 * its reviewer's note and name), In progress, Waiting for review; done
 * tasks only on request; each group the longest in its state first. A
 * person who may take work sees one line per project of theirs with
 * backlog tasks, linking to its Pendientes; a volunteer sees their own
 * tasks and no such line.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { holdVolume, seedMember, seedProject, seedVolume } from "../helpers/project-volumes";
import { seedTaskRow } from "../helpers/task-envelope";
import { grantContext, impersonationContext, tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";

const DAY = 86_400_000;
const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();

async function load(user: User, search = "") {
  const page = await import("../../app/routes/_auth.mi-trabajo");
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: true }));
  ctx.set(grantContext, null);
  ctx.set(impersonationContext, null);
  (ctx as any).cloudflare = { env };
  await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any, async () => new Response(null));
  return (await page.loader({ request: new Request(`https://neogranadina.fisqua.test/mi-trabajo${search}`), context: ctx, params: {} } as any)) as any;
}

describe("My work", () => {
  let me: User, rev: User, vol: User, lead: User, projectId: string;
  const ids: Record<string, string> = {};

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const u = async (standing: User["standing"], name: string) => {
      const row = await createTestUser({ name });
      return makeUserContext({ id: row.id, email: row.email, name, standing });
    };
    me = await u("cataloguer", "Me");
    rev = await u("reviewer", "Rita Reviewer");
    vol = await u("volunteer", "Vol");
    lead = await u("cataloguer", "Lead");
    projectId = await seedProject(lead.id);
    await seedMember(projectId, lead.id, "lead", "cataloguer");
    await seedMember(projectId, me.id, "cataloguer");
    await seedMember(projectId, rev.id, "reviewer");
    await seedMember(projectId, vol.id, "member", "volunteer");
    const task = async (assigneeId: string | null, state: string, daysAgo: number, extra: Record<string, unknown> = {}) => {
      const v = await seedVolume({ projectId, status: "in_progress" });
      await holdVolume(projectId, v, 1);
      const over: Record<string, unknown> = { ...extra };
      if (state === "sent_back") Object.assign(over, { reviewOutcome: "sent_back", reviewRequired: true, reviewerId: rev.id });
      if (state === "in_review") Object.assign(over, { reviewRequired: true });
      if (state === "done") Object.assign(over, { reviewRequired: false, closedAt: Date.now() });
      const id = await seedTaskRow({ projectId, originUserId: lead.id, kind: "cataloguing.segmentation", subjectType: "volume", subjectId: v, state: state as any, ...(assigneeId ? { assigneeId } : {}), ...over });
      await run("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, 'volume', ?, 'work')", id, v);
      const from = state === "sent_back" ? "in_review" : state === "backlog" ? null : "backlog";
      await run(
        "INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, ?)",
        crypto.randomUUID(), id, state === "sent_back" ? "sent_back" : "assigned", state === "sent_back" ? rev.id : null, state === "sent_back" ? null : "test", from, state, state === "sent_back" ? "Faltan las fechas" : null, Date.now() - daysAgo * DAY,
      );
      return id;
    };
    ids.assigned = await task(me.id, "assigned", 1);
    ids.sentBack = await task(me.id, "sent_back", 4);
    ids.inProgress = await task(me.id, "in_progress", 2);
    ids.inReview = await task(me.id, "in_review", 3);
    ids.done = await task(me.id, "done", 6);
    ids.backlog1 = await task(null, "backlog", 0);
    ids.backlog2 = await task(null, "backlog", 0);
    ids.volTask = await task(vol.id, "assigned", 1);
  });

  it("groups the person's tasks by what comes next, the longest in its state first", async () => {
    const data = await load(me);
    expect(data.toDo.map((c: any) => c.task.id)).toEqual([ids.sentBack, ids.assigned]);
    expect(data.inProgress.map((c: any) => c.task.id)).toEqual([ids.inProgress]);
    expect(data.waiting.map((c: any) => c.task.id)).toEqual([ids.inReview]);
    expect(data.done).toBeNull();
    expect(data.sentBack[ids.sentBack]).toEqual({ note: "Faltan las fechas", by: "Rita Reviewer" });
  });

  it("shows done tasks only on request", async () => {
    const data = await load(me, "?done=1");
    expect(data.done.map((c: any) => c.task.id)).toEqual([ids.done]);
  });

  it("offers one line per project with backlog tasks to someone who may take work", async () => {
    const data = await load(me);
    expect(data.toTake).toEqual([{ projectId, name: expect.any(String), count: 2 }]);
  });

  it("a volunteer sees their own tasks and no line to the backlog", async () => {
    const data = await load(vol);
    expect(data.toDo.map((c: any) => c.task.id)).toEqual([ids.volTask]);
    expect(data.toTake).toEqual([]);
  });
});

// @version v0.12.0
