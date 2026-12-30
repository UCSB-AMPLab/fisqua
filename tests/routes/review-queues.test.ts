/**
 * Tests — review queues show the work a person may review
 *
 * This suite pins that the review queue and the To review page list the
 * tasks in review the person may review (`reviewableBy`): a task with no named reviewer shows for every
 * Reviewer of the workspace, and a task naming a reviewer shows for
 * that reviewer only. The doer never sees their own work to review.
 * A project's Lead without the Reviewer standing reviews the unnamed
 * work of their project too: it is in their queue and they may approve
 * it, but not work in another project or work naming someone else.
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
import { holdVolume, seedEntry, seedMember, seedProject, seedVolume } from "../helpers/project-volumes";
import { db, seedTaskRow } from "../helpers/task-envelope";
import { tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { loadTaskActor } from "../../app/lib/tasks/actor.server";
import { reviewableBy, reviewQueueBySubject, reviewSubjectIdsOf } from "../../app/lib/tasks/subject-task.server";
import { approveTask, setReviewer } from "../../app/lib/tasks/envelope.server";

const tenant = () => makeTenantContext({ id: T, workSystemEnabled: true });

describe("review queues", () => {
  let cat: User, rev: User, rev2: User, projectId: string, unnamedVol: string, namedVol: string, unnamedEntry: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const u = async (standing: User["standing"]) => {
      const row = await createTestUser();
      return makeUserContext({ id: row.id, email: row.email, standing });
    };
    cat = await u("cataloguer");
    rev = await u("reviewer");
    rev2 = await u("reviewer");
    projectId = await seedProject(cat.id);
    for (const p of [cat, rev, rev2]) await seedMember(projectId, p.id, p.standing as "cataloguer" | "reviewer");
    unnamedVol = await seedVolume({ projectId, status: "segmented" });
    namedVol = await seedVolume({ projectId, status: "segmented" });
    await holdVolume(projectId, unnamedVol, 1);
    await holdVolume(projectId, namedVol, 2);
    unnamedEntry = await seedEntry(unnamedVol, 0, "described");
    // Each task covers its volume, as filing writes it.
    const inReview = async (kind: string, subjectType: string, subjectId: string, volumeId: string, reviewerId: string | null) => {
      const id = await seedTaskRow({ projectId, originUserId: cat.id, kind, subjectType, subjectId, assigneeId: cat.id, reviewerId, state: "in_review", reviewRequired: true });
      await env.DB.prepare("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, 'volume', ?, 'read')").bind(id, volumeId).run();
    };
    await inReview("cataloguing.segmentation", "volume", unnamedVol, unnamedVol, null);
    await inReview("cataloguing.segmentation", "volume", namedVol, namedVol, rev2.id);
    await inReview("cataloguing.description", "entry", unnamedEntry, unnamedVol, null);
  });

  const actor = (u: User) => loadTaskActor(db(), tenant(), u);

  it("lists unnamed review work for every Reviewer and named work for its reviewer", async () => {
    const ids = async (u: User) => (await reviewableBy(db(), tenant(), await actor(u))).map((t) => t.subjectId).sort();
    expect(await ids(rev)).toEqual([unnamedVol, unnamedEntry].sort());
    expect(await ids(rev2)).toEqual([unnamedVol, namedVol, unnamedEntry].sort());
    expect(await ids(cat)).toEqual([]);
  });

  it("To review lists the same work, named work first", async () => {
    const page = await import("../../app/routes/_auth.por-revisar");
    const ctx = new RouterContextProvider();
    ctx.set(userContext, rev2);
    ctx.set(tenantContext, tenant());
    (ctx as any).cloudflare = { env };
    await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any, async () => new Response(null));
    const data = (await page.loader({ request: new Request("http://neogranadina.fisqua.test/por-revisar"), context: ctx, params: {} } as any)) as any;
    expect(data.named.map((c: { task: { subjectId: string } }) => c.task.subjectId)).toEqual([namedVol]);
    expect(data.open.map((c: { task: { subjectId: string } }) => c.task.subjectId).sort()).toEqual([unnamedVol, unnamedEntry].sort());
  });
});

describe("a project's Lead reviews its unnamed work", () => {
  let doer: User, lead: User, rev: User, projectId: string, otherProject: string;
  let unnamed: string, named: string, elsewhere: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const u = async (standing: User["standing"]) => {
      const row = await createTestUser();
      return makeUserContext({ id: row.id, email: row.email, standing });
    };
    doer = await u("cataloguer");
    lead = await u("cataloguer");
    rev = await u("reviewer");
    projectId = await seedProject(lead.id);
    otherProject = await seedProject(doer.id);
    await seedMember(projectId, lead.id, "lead", "cataloguer");
    await seedMember(projectId, doer.id, "cataloguer");
    await seedMember(projectId, rev.id, "reviewer");
    await seedMember(otherProject, doer.id, "cataloguer");
    await seedMember(otherProject, lead.id, "member", "cataloguer");
    const vol = async (p: string) => {
      const v = await seedVolume({ projectId: p, status: "segmented" });
      await holdVolume(p, v, 1);
      await seedEntry(v, 0);
      return v;
    };
    const inReview = async (p: string, volumeId: string, reviewerId: string | null) => {
      const id = await seedTaskRow({ projectId: p, originUserId: doer.id, kind: "cataloguing.segmentation", subjectType: "volume", subjectId: volumeId, assigneeId: doer.id, reviewerId, state: "in_review", reviewRequired: true });
      await env.DB.prepare("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, 'volume', ?, 'work')").bind(id, volumeId).run();
      return id;
    };
    unnamed = await inReview(projectId, await vol(projectId), null);
    named = await inReview(projectId, await vol(projectId), rev.id);
    elsewhere = await inReview(otherProject, await vol(otherProject), null);
  });

  const actor = (u: User) => loadTaskActor(db(), tenant(), u);
  const writeId = async (id: string) => (await env.DB.prepare("SELECT write_id FROM tasks WHERE id = ?").bind(id).first<{ write_id: string }>())!.write_id;

  it("lists the unnamed work of their project in their queue, and nothing else", async () => {
    const a = await actor(lead);
    expect((await reviewableBy(db(), tenant(), a)).map((t) => t.id)).toEqual([unnamed]);
    const ids = (await reviewSubjectIdsOf(db(), a, "cataloguing.segmentation", { inReviewOnly: true }).all()).map((r) => r.id);
    expect(ids).toHaveLength(1);
  });

  it("lists nothing for a Lead who could approve nothing: with no standing, or a volunteer while the workspace takes none", async () => {
    for (const standing of [null, "volunteer"] as const) {
      const a = await loadTaskActor(db(), makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: false }), { ...lead, standing });
      for (const reviewerId of [null, lead.id]) {
        await env.DB.prepare("UPDATE tasks SET reviewer_id = ? WHERE id = ?").bind(reviewerId, unnamed).run();
        expect(await reviewableBy(db(), tenant(), a)).toEqual([]);
        expect((await reviewQueueBySubject(db(), tenant(), a, "cataloguing.segmentation")).size).toBe(0);
        for (const inReviewOnly of [true, false]) expect(await reviewSubjectIdsOf(db(), a, "cataloguing.segmentation", { inReviewOnly }).all()).toEqual([]);
      }
    }
  });

  it("approves unnamed work in their project, but not work elsewhere or work naming someone else", async () => {
    const c = { db: db(), tenant: tenant(), actor: await actor(lead), now: Date.now() };
    expect(await approveTask(c, { taskId: elsewhere, expectedWriteId: await writeId(elsewhere) })).toEqual({ ok: false, reason: "not_allowed" });
    expect(await approveTask(c, { taskId: named, expectedWriteId: await writeId(named) })).toEqual({ ok: false, reason: "not_allowed" });
    expect(await approveTask(c, { taskId: unnamed, expectedWriteId: await writeId(unnamed) })).toEqual({ ok: true });
  });

  it("may claim unnamed work of their project as its reviewer", async () => {
    const c = { db: db(), tenant: tenant(), actor: await actor(lead), now: Date.now() };
    expect(await setReviewer(c, { taskId: unnamed, reviewerId: lead.id, expectedWriteId: await writeId(unnamed) })).toEqual({ ok: true });
  });
});

// @version v0.12.0
