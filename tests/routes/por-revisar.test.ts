/**
 * Tests — To review
 *
 * This suite pins the To review page (`/por-revisar`): tasks in review
 * named to the person come first («Para ti»), then those open to them
 * (the Reviewer standing, or a Lead of the task's project); each list
 * the longest in review first, each row linking to the record where the
 * review is done; the doer never sees their own work; a project's Lead
 * without the Reviewer standing sees the unnamed work of their project;
 * a volunteer is refused with 403.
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

async function load(user: User) {
  const page = await import("../../app/routes/_auth.por-revisar");
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true }));
  ctx.set(grantContext, null);
  ctx.set(impersonationContext, null);
  (ctx as any).cloudflare = { env };
  await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any, async () => new Response(null));
  try {
    return { status: 200, data: (await page.loader({ request: new Request("https://neogranadina.fisqua.test/por-revisar"), context: ctx, params: {} } as any)) as any };
  } catch (e) {
    if (e instanceof Response) return { status: e.status, data: null };
    throw e;
  }
}

describe("To review", () => {
  let doer: User, rev: User, lead: User, projectId: string;
  let namedOld: string, namedNew: string, unnamed: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const u = async (standing: User["standing"]) => {
      const row = await createTestUser();
      return makeUserContext({ id: row.id, email: row.email, standing });
    };
    doer = await u("cataloguer");
    rev = await u("reviewer");
    lead = await u("cataloguer");
    projectId = await seedProject(lead.id);
    await seedMember(projectId, lead.id, "lead", "cataloguer");
    await seedMember(projectId, doer.id, "cataloguer");
    await seedMember(projectId, rev.id, "reviewer");
    const inReview = async (reviewerId: string | null, since: number) => {
      const v = await seedVolume({ projectId, status: "segmented" });
      await holdVolume(projectId, v, 1);
      const id = await seedTaskRow({ projectId, originUserId: lead.id, kind: "cataloguing.segmentation", subjectType: "volume", subjectId: v, assigneeId: doer.id, reviewerId, state: "in_review", reviewRequired: true });
      await run("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, 'volume', ?, 'work')", id, v);
      await run("INSERT INTO task_events (id, task_id, event, actor_user_id, actor_label, named_user_id, from_state, to_state, note, result, created_at) VALUES (?, ?, 'submitted', NULL, 'test', NULL, 'in_progress', 'in_review', NULL, NULL, ?)", crypto.randomUUID(), id, since);
      return id;
    };
    namedNew = await inReview(rev.id, Date.now() - 1 * DAY);
    namedOld = await inReview(rev.id, Date.now() - 5 * DAY);
    unnamed = await inReview(null, Date.now() - 3 * DAY);
  });

  it("lists work named to the person first, then work open to them, the longest in review first", async () => {
    const { data } = await load(rev);
    expect(data.named.map((c: any) => c.task.id)).toEqual([namedOld, namedNew]);
    expect(data.open.map((c: any) => c.task.id)).toEqual([unnamed]);
    expect(data.named[0].daysInState).toBe(5);
    expect(data.named[0].href).toMatch(new RegExp(`^/projects/${projectId}/volumes/`));
  });

  it("shows a Lead the unnamed work of their project, and the doer nothing", async () => {
    const { data } = await load(lead);
    expect(data.named).toEqual([]);
    expect(data.open.map((c: any) => c.task.id)).toEqual([unnamed]);
    const forDoer = (await load(doer)).data;
    expect([...forDoer.named, ...forDoer.open]).toEqual([]);
  });

  it("refuses a volunteer", async () => {
    const vol = makeUserContext({ id: (await createTestUser()).id, standing: "volunteer" });
    expect((await load(vol)).status).toBe(403);
  });
});

// @version v0.12.0
