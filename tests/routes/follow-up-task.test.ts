/**
 * Tests — turning a comment thread into a task, and the task's page
 *
 * This suite drives the act "Turn into a task" of the four Comments
 * pages and the page of the task it files (`/tareas/:taskId`). It pins
 * that:
 *
 *   - an admin of the area files the task from an open thread, in the
 *     workspace's standing project, with the thread as its origin, given
 *     to someone or left in the backlog, and the instruction is kept as a
 *     reply in the thread; a refusal keeps nothing, the reply included;
 *   - a thread has one open task at a time, and none is made from a
 *     resolved thread, by anyone who is not an admin of the area, or by a
 *     steward from another workspace's thread;
 *   - the task is given only to people who can open the record, here and
 *     in the backlog, and only they are offered;
 *   - while the task is open, its thread is not resolved by hand and its
 *     first comment is not deleted;
 *   - finishing the task, with review or without it, keeps what was done
 *     as its result and resolves the thread, by whoever closed it;
 *     withdrawing it leaves the thread open, and another can be made;
 *   - a refusal makes no project, and nobody becomes the Lead of
 *     authority work they do not administer;
 *   - a reviewer is named, and offered, only if they can open the record
 *     and approve the work, which someone with no standing cannot, even
 *     a Lead; one who no longer can is cleared when the work is
 *     submitted, and no such person is asked to review it;
 *   - on work the stewards review, the reviewer stored is ignored and
 *     cleared when the work is given to someone, and a steward doing it
 *     is not told that anyone reviews it;
 *   - whoever cannot open the record is given neither its name nor a link
 *     by the work board, here or from another workspace, the volume
 *     board, the backlog, My work or the digest, and is not asked to
 *     review the task; a query on a record the workspace does not see
 *     has no name either;
 *   - the page opens for whoever opens the record, and the thread and the
 *     record's history link the task.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { insertRow } from "../helpers/media-pipeline";
import { holdVolume, seedMember, seedRepository, seedVolume } from "../helpers/project-volumes";
import { seedThread, shareFederation } from "../helpers/record-threads";
import { grantContext, impersonationContext, tenantContext, userContext, type Tenant, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { taskCards } from "../../app/lib/tasks/board.server";
import { loadTaskActor } from "../../app/lib/tasks/actor.server";
import { takeFromBacklog } from "../../app/lib/tasks/backlog.server";
import { openableTasks } from "../../app/lib/tasks/open.server";
import { listThreads, setThreadResolved, threadAccess } from "../../app/lib/record-threads.server";
import { recordingD1 } from "../helpers/recording-d1";
import { seedTaskRow } from "../helpers/task-envelope";
import { emailTranslator } from "../../app/lib/email-locale.server";
import { runNotificationSweep } from "../../app/lib/notification-sweep.server";
import { loadComments } from "../../app/lib/record-comments-page.server";
import { peopleFor } from "../../app/lib/tasks/cards";
import { assignTask, fileTask, fileTasks, setReviewer, takeOverTask } from "../../app/lib/tasks/envelope.server";
import { pairSubject } from "../../app/lib/tasks/kinds/duplicate.server";
import { kindOf } from "../../app/lib/tasks/registry.server";
import { loadHomeWork } from "../../app/lib/work-pages.server";
import type { HistoryRecordType } from "../../app/lib/record-history";

const PAGES = {
  description: () => import("../../app/routes/_auth.admin.descriptions.$id.comments"),
  repository: () => import("../../app/routes/_auth.admin.repositories.$id.comments"),
  entity: () => import("../../app/routes/_auth.admin.entities.$id.comments"),
  place: () => import("../../app/routes/_auth.admin.places.$id.comments"),
};
const IDS: Record<HistoryRecordType, string> = { description: "d-a", repository: "r-a", entity: "ent-a", place: "pl-a" };
const PATHS: Record<HistoryRecordType, string> = { description: "descriptions", repository: "repositories", entity: "entities", place: "places" };
const db = () => drizzle(env.DB);
const all = async (query: string, ...binds: unknown[]) => (await env.DB.prepare(query).bind(...binds).all<Record<string, any>>()).results;
const row = async (table: string, id: string) => (await all(`SELECT * FROM ${table} WHERE id = ?`, id))[0];

async function ctxFor(user: User, tenant: Partial<Tenant> = {}) {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true, ...tenant }));
  ctx.set(grantContext, null);
  ctx.set(impersonationContext, null);
  (ctx as any).cloudflare = { env };
  await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any, async () => new Response(null));
  return ctx;
}

async function answer(run: () => Promise<any>): Promise<{ status: number; data: any }> {
  try {
    const out = await run();
    if (out instanceof Response) return { status: out.status, data: await out.json() };
    return out?.type === "DataWithResponseInit" ? { status: out.init?.status ?? 200, data: out.data } : { status: 200, data: out };
  } catch (e) {
    if (e instanceof Response) return { status: e.status, data: null };
    throw e;
  }
}

async function comments(type: HistoryRecordType, user: User, form?: Record<string, string>, tenant: Partial<Tenant> = {}) {
  const page: any = await PAGES[type]();
  const id = IDS[type];
  const request = new Request(`https://neogranadina.fisqua.test/admin/${PATHS[type]}/${id}/comments`, form ? { method: "POST", body: new URLSearchParams(form) } : {});
  const args = { request, context: await ctxFor(user, tenant), params: { id } };
  return answer(() => (form ? page.action(args) : page.loader(args)));
}

async function task(user: User, taskId: string, form?: Record<string, string>, tenant: Partial<Tenant> = {}) {
  const page: any = await import("../../app/routes/_auth.tareas.$taskId");
  const fields = form && { writeId: (await row("tasks", taskId)).write_id, ...form };
  const request = new Request(`https://neogranadina.fisqua.test/tareas/${taskId}`, fields ? { method: "POST", body: new URLSearchParams(fields) } : {});
  const args = { request, context: await ctxFor(user, tenant), params: { taskId } };
  return answer(() => (fields ? page.action(args) : page.loader(args)));
}

/** Turns a new thread on the record into a task and gives both ids. */
async function make(type: HistoryRecordType, over: Record<string, string> = {}) {
  const threadId = await seedThread(type, IDS[type], admin.id, { text: "Is the date right?" });
  expect(await comments(type, admin, { _action: "turnIntoTask", threadId, ...over })).toEqual({ status: 200, data: { ok: true } });
  const [made] = await all("SELECT id FROM tasks WHERE origin_ref = ?", threadId);
  return { threadId, taskId: made.id as string };
}

/** Someone who opens the records and leads the project, and holds no standing. */
async function idleLead(projectId: string): Promise<User> {
  const { id, email } = await createTestUser({ name: "Idle lead" });
  await env.DB.prepare("UPDATE users SET is_records_admin = 1 WHERE id = ?").bind(id).run();
  await seedMember(projectId, id, "lead");
  return makeUserContext({ id, email, name: "Idle lead", isRecordsAdmin: true, standing: null });
}

let admin: User, records: User, authorities: User, reviewer: User, plain: User, theirs: User;

beforeAll(applyMigrations);
beforeEach(async () => {
  await cleanDatabase();
  const person = async (name: string, flags: Partial<User> = {}) => {
    const u = await createTestUser({ name, isAdmin: flags.isAdmin, tenantId: flags.tenantId });
    await env.DB.prepare("UPDATE users SET is_records_admin = ?, is_authorities_admin = ? WHERE id = ?").bind(flags.isRecordsAdmin ? 1 : 0, flags.isAuthoritiesAdmin ? 1 : 0, u.id).run();
    const standing = flags.standing ?? "cataloguer";
    if (!flags.tenantId) await insertRow("workspace_standings", { tenant_id: T, user_id: u.id, standing, set_at: 1 });
    return makeUserContext({ id: u.id, email: u.email, name, standing, ...flags });
  };
  admin = await person("Admin", { isAdmin: true });
  records = await person("Records", { isRecordsAdmin: true });
  authorities = await person("Authorities", { isAuthoritiesAdmin: true });
  reviewer = await person("Reviewer", { isRecordsAdmin: true, isAuthoritiesAdmin: true, standing: "reviewer" });
  plain = await person("Plain");
  theirs = await person("Their admin", { isAdmin: true, tenantId: OTHER });
  await seedRepository(T, IDS.repository);
  await createTestDescription({ id: IDS.description, tenantId: T, repositoryId: IDS.repository, descriptionLevel: "item", referenceCode: "co-test-1", title: "A letter" });
  await createTestEntity({ id: IDS.entity, entityCode: "ne-a00001", displayName: "Person A" });
  await createTestPlace({ id: IDS.place, placeCode: "nl-a00001", displayName: "Place A" });
});

describe("turning a thread into a task", () => {
  it("files it in the standing project with the thread as its origin, on each type of record", async () => {
    for (const type of Object.keys(IDS) as HistoryRecordType[]) {
      const { threadId, taskId } = await make(type);
      const area = type === "entity" || type === "place" ? "authorities" : "records";
      const filed = await row("tasks", taskId);
      expect(filed).toMatchObject({ kind: `${area}.follow-up`, subject_type: type, subject_id: IDS[type], origin_kind: "thread", origin_ref: threadId, origin_user_id: admin.id, state: "backlog", assignee_id: null });
      expect((await row("projects", filed.project_id)).settings).toContain("standing");
      expect(await all("SELECT record_type, record_id, access FROM task_records WHERE task_id = ?", taskId)).toEqual([{ record_type: type, record_id: IDS[type], access: "work" }]);
      const page = (await comments(type, admin)).data;
      expect(page.threads[0].task).toEqual({ open: true, state: "backlog", href: `/tareas/${taskId}` });
      expect(page.threads[0].comments).toHaveLength(1);
    }
  });

  it("gives it to a person and keeps the instruction as a reply, in one move", async () => {
    const { threadId, taskId } = await make("description", { assigneeId: records.id, instruction: "Check it against the original." });
    expect(await row("tasks", taskId)).toMatchObject({ state: "assigned", assignee_id: records.id });
    const replies = await all("SELECT text, author_id, tenant_id FROM comments WHERE parent_id = ?", threadId);
    expect(replies).toEqual([{ text: "Check it against the original.", author_id: admin.id, tenant_id: T }]);
    expect(await all("SELECT user_id, kind FROM notification_outbox")).toEqual([{ user_id: records.id, kind: "task_assigned" }]);
  });

  it("makes one task at a time from a thread, and keeps nothing when it is refused", async () => {
    const { threadId } = await make("entity");
    expect(await comments("entity", admin, { _action: "turnIntoTask", threadId, instruction: "Again" })).toEqual({ status: 409, data: { ok: false, error: "not_made" } });
    const resolved = await seedThread("entity", IDS.entity, admin.id, { resolved_at: 2, resolved_by: admin.id });
    expect((await comments("entity", admin, { _action: "turnIntoTask", threadId: resolved })).data.error).toBe("not_made");
    const long = await seedThread("entity", IDS.entity, admin.id);
    expect((await comments("entity", admin, { _action: "turnIntoTask", threadId: long, instruction: "x".repeat(2001) })).data.error).toBe("length");
    expect(await all("SELECT id FROM tasks")).toHaveLength(1);
    expect(await all("SELECT id FROM comments WHERE parent_id IS NOT NULL")).toEqual([]);
  });

  it("is for the admins of the area, who alone are given the people", async () => {
    const staff = { ...plain, worksInEveryArea: true };
    const threadId = await seedThread("description", IDS.description, admin.id);
    const read = (await comments("description", staff)).data;
    expect([read.threads[0].moderated, read.assignees]).toEqual([false, []]);
    expect(await comments("description", staff, { _action: "turnIntoTask", threadId })).toMatchObject({ status: 409, data: { error: "not_made" } });
    expect(await all("SELECT id FROM tasks")).toEqual([]);
    expect((await comments("description", records, { _action: "turnIntoTask", threadId })).data).toEqual({ ok: true });
  });

  it("offers, and takes, only people who can open the record", async () => {
    await insertRow("federation_memberships", { id: "m-1", user_id: theirs.id, federation_id: makeTenantContext().federationId, role: "staff", created_at: 1 });
    const offered = async (type: HistoryRecordType) => (await comments(type, admin)).data.assignees.map((p: any) => p.name);
    for (const type of ["description", "place"] as const) await seedThread(type, IDS[type], admin.id);
    expect(await offered("description")).toEqual(["Admin", "Records", "Reviewer", "Their admin"]);
    expect(await offered("place")).toEqual(["Admin", "Authorities", "Reviewer", "Their admin"]);
    const threadId = await seedThread("description", IDS.description, admin.id);
    for (const assigneeId of [plain.id, authorities.id, "nobody"]) {
      expect(await comments("description", admin, { _action: "turnIntoTask", threadId, assigneeId })).toMatchObject({ data: { ok: false, error: "not_made" } });
    }
    expect((await comments("description", admin, { _action: "turnIntoTask", threadId, assigneeId: theirs.id })).data).toEqual({ ok: true });
  });

  it("is taken from the backlog only by someone who can open the record", async () => {
    const { taskId } = await make("description");
    const { project_id: projectId } = await row("tasks", taskId);
    const take = async (user: User) => {
      const tenant = makeTenantContext({ id: T, workSystemEnabled: true });
      return takeFromBacklog({ db: db(), tenant, actor: await loadTaskActor(db(), tenant, user), now: 5 } as any, { projectId, taskId });
    };
    await seedMember(projectId, plain.id, "member");
    expect(await take(plain)).toEqual({ ok: false, reason: "not_allowed" });
    expect(await take(records)).toEqual({ ok: true });
    // A platform admin of another workspace, without a grant, opens every record.
    const { taskId: other } = await make("place");
    const { project_id: standing } = await row("tasks", other);
    await env.DB.prepare("UPDATE users SET is_platform_admin = 1 WHERE id = ?").bind(theirs.id).run();
    const tenant = makeTenantContext({ id: T, workSystemEnabled: true });
    const actor = await loadTaskActor(db(), tenant, { ...theirs, standing: "reviewer", isPlatformAdmin: true } as User);
    expect(await takeFromBacklog({ db: db(), tenant, actor, now: 5 } as any, { projectId: standing, taskId: other })).toEqual({ ok: true });
  });

  it("makes no project when it is refused", async () => {
    const threadId = await seedThread("description", IDS.description, admin.id);
    const resolved = await seedThread("description", IDS.description, admin.id, { resolved_at: 2, resolved_by: admin.id });
    const refused: Array<[User, Record<string, string>]> = [
      [{ ...plain, worksInEveryArea: true }, { threadId }],
      [admin, { threadId, assigneeId: plain.id }],
      [admin, { threadId: resolved }],
      [admin, { threadId: "nothing" }],
    ];
    for (const [user, fields] of refused) expect((await comments("description", user, { _action: "turnIntoTask", ...fields })).data).toEqual({ ok: false, error: "not_made" });
    expect(await all("SELECT id FROM projects")).toEqual([]);
    expect(await all("SELECT id FROM project_members")).toEqual([]);
  });

  it("makes no one the Lead of authority work who does not administer it", async () => {
    const threadId = await seedThread("description", IDS.description, admin.id);
    expect((await comments("description", records, { _action: "turnIntoTask", threadId })).data).toEqual({ ok: true });
    expect(await all("SELECT user_id FROM project_members")).toEqual([]);
  });

  it("is for an admin of the area with no standing too", async () => {
    await env.DB.prepare("DELETE FROM workspace_standings WHERE user_id = ?").bind(records.id).run();
    const threadId = await seedThread("description", IDS.description, admin.id);
    expect((await comments("description", { ...records, standing: null }, { _action: "turnIntoTask", threadId })).data).toEqual({ ok: true });
  });

  it("offers a platform admin at home in the workspace, with no standing of their own", async () => {
    const person = async (name: string, tenantId: string) => {
      const { id } = await createTestUser({ name, isAdmin: true, tenantId });
      await env.DB.prepare("UPDATE users SET is_platform_admin = 1 WHERE id = ?").bind(id).run();
      return id;
    };
    const [home, away] = [await person("Home platform admin", T), await person("Other platform admin", OTHER)];
    const threadId = await seedThread("description", IDS.description, admin.id);
    const offered = (await comments("description", admin)).data.assignees.map((p: any) => p.id);
    expect(offered).toContain(home);
    expect(offered).not.toContain(away);
    expect((await comments("description", admin, { _action: "turnIntoTask", threadId, assigneeId: home })).data).toEqual({ ok: true });
  });

  it("neither offers nor takes a grant-holder while their federation is suspended", async () => {
    const federationId = makeTenantContext().federationId;
    await insertRow("federation_memberships", { id: "m-1", user_id: theirs.id, federation_id: federationId, role: "staff", created_at: 1 });
    const threadId = await seedThread("description", IDS.description, admin.id);
    await env.DB.prepare("UPDATE federations SET status = 'suspended' WHERE id = ?").bind(federationId).run();
    onTestFinished(async () => void (await env.DB.prepare("UPDATE federations SET status = 'active' WHERE id = ?").bind(federationId).run()));
    expect((await comments("description", admin)).data.assignees.map((p: any) => p.name)).toEqual(["Admin", "Records", "Reviewer"]);
    expect((await comments("description", admin, { _action: "turnIntoTask", threadId, assigneeId: theirs.id })).data).toEqual({ ok: false, error: "not_made" });
  });

  it("reads the people only for a page that offers the form, and by their keys", async () => {
    const read = async () => {
      const { db: recorded, statements } = recordingD1();
      const context = await ctxFor(admin);
      (context as any).cloudflare = { env: { ...env, DB: recorded } };
      const data = await loadComments({ request: new Request("https://neogranadina.fisqua.test/"), params: { id: IDS.description }, context } as any, "description");
      return { offered: data.assignees.length, people: statements.filter((s) => /workspace_standings/.test(s.sql)), statements };
    };
    await seedThread("description", IDS.description, admin.id, { resolved_at: 2, resolved_by: admin.id });
    await make("description");
    expect(await read()).toMatchObject({ offered: 0, people: [] });
    await seedThread("description", IDS.description, admin.id);
    const { offered, statements } = await read();
    expect(offered).toBe(3);
    // Every read but one: no index gives the platform admins at home in a workspace.
    const throughThePeople = statements.filter((s) => /"users"."tenant_id" = \? and "users"."is_platform_admin" = \?/.test(s.sql));
    expect(throughThePeople).toHaveLength(1);
    for (const s of statements.filter((x) => /"?users"?|workspace_standings/.test(x.sql) && !throughThePeople.includes(x))) {
      const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${s.sql}`).bind(...Array(s.binds).fill("[]")).all<{ detail: string }>()).results.map((r) => r.detail);
      expect(plan.filter((d) => /SCAN (users|workspace_standings|federation_memberships)/.test(d))).toEqual([]);
    }
  });

  it("is not made by a steward from a thread of another workspace", async () => {
    await shareFederation();
    const threadId = await seedThread("entity", IDS.entity, theirs.id, { tenant_id: OTHER });
    // The admin of the federation's lead workspace is a steward.
    expect((await comments("entity", admin)).data.threads).toMatchObject([{ id: threadId, moderated: false, task: null }]);
    expect((await comments("entity", admin, { _action: "turnIntoTask", threadId })).data).toEqual({ ok: false, error: "not_made" });
    expect(await all("SELECT id FROM tasks")).toEqual([]);
  });
});

describe("while the task is open", () => {
  it("is asked for through the record's own index of tasks", async () => {
    const { db: recorded, statements, batched } = recordingD1();
    const access = await threadAccess(drizzle(recorded), admin, makeTenantContext({ id: T, workSystemEnabled: true }), { type: "entity", id: IDS.entity });
    const threadId = await seedThread("entity", IDS.entity, admin.id);
    await listThreads(drizzle(recorded), access);
    await setThreadResolved(drizzle(recorded), access, threadId, true, 5);
    const reads = [...statements, ...batched].filter((s) => /\btasks"? /.test(s.sql));
    expect(reads.length).toBeGreaterThanOrEqual(3);
    for (const read of reads) {
      const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${read.sql}`).bind(...Array(read.binds).fill("x")).all<{ detail: string }>()).results.map((r) => r.detail).join("\n");
      expect(plan).toMatch(/SEARCH (f|tasks) USING INDEX tasks_subject_idx \(subject_type=\? AND subject_id=\?/);
    }
  });

  it("keeps the thread open and its first comment in place", async () => {
    const { threadId, taskId } = await make("place", { instruction: "Look again." });
    expect(await comments("place", admin, { _action: "resolve", threadId })).toEqual({ status: 409, data: { ok: false, error: "in_task" } });
    expect(await comments("place", admin, { _action: "deleteComment", commentId: threadId })).toEqual({ status: 409, data: { ok: false, error: "in_task" } });
    const [reply] = await all("SELECT id FROM comments WHERE parent_id = ?", threadId);
    expect((await comments("place", admin, { _action: "deleteComment", commentId: reply.id })).data).toEqual({ ok: true });
    expect((await task(admin, taskId, { intent: "withdraw", note: "Not needed" })).data).toEqual({ ok: true });
    expect(await row("comments", threadId)).toMatchObject({ resolved_at: null, deleted_at: null });
    expect((await comments("place", admin)).data.threads[0].task).toMatchObject({ open: false, state: "withdrawn" });
    expect((await comments("place", admin, { _action: "turnIntoTask", threadId })).data).toEqual({ ok: true });
    expect((await comments("place", admin)).data.threads[0].task).toMatchObject({ open: true, state: "backlog" });
  });
});

describe("naming who does it and who reviews it", () => {
  const pendientes = async (user: User, projectId: string, fields?: Array<[string, string]>) => {
    const page: any = await import("../../app/routes/_auth.projects.$id.pendientes");
    const body = new FormData();
    for (const [k, v] of fields ?? []) body.append(k, v);
    const args = { request: new Request(`https://neogranadina.fisqua.test/projects/${projectId}/pendientes`, fields ? { method: "POST", body } : {}), context: await ctxFor(user), params: { id: projectId } };
    return answer(() => (fields ? page.action(args) : page.loader(args)));
  };

  it("takes, and offers, only a reviewer who can open the record", async () => {
    const { taskId } = await make("description");
    const { project_id: projectId } = await row("tasks", taskId);
    const blind = (await createTestUser({ name: "Blind reviewer" })).id;
    await insertRow("workspace_standings", { tenant_id: T, user_id: blind, standing: "reviewer", set_at: 1 });
    for (const id of [records.id, reviewer.id, blind, plain.id]) await seedMember(projectId, id, "member");
    const data = (await pendientes(admin, projectId)).data;
    expect(Object.keys(data.openTo)).toEqual(["records.follow-up"]);
    expect([...data.openTo["records.follow-up"]].sort()).toEqual([admin.id, records.id, reviewer.id].sort());
    const kinds = ["records.follow-up"];
    expect(peopleFor(data.reviewers, kinds, data.reviewersOf).map((p: any) => p.id).sort()).toEqual([admin.id, reviewer.id].sort());
    expect(peopleFor(data.reviewers, ["cataloguing.description"], data.reviewersOf)).toEqual(data.reviewers);

    const assign = (reviewerId: string) => pendientes(admin, projectId, [["_action", "assign"], ["taskId", taskId], ["assigneeId", records.id], ["reviewerId", reviewerId]]);
    expect((await assign(blind)).data).toMatchObject({ assigned: 0, skipped: 1 });
    expect(await row("tasks", taskId)).toMatchObject({ state: "backlog", reviewer_id: null });
    expect((await assign(reviewer.id)).data).toMatchObject({ assigned: 1, skipped: 0 });
    expect(await row("tasks", taskId)).toMatchObject({ assignee_id: records.id, reviewer_id: reviewer.id });

    // Nor is one named once the work is given.
    const tenant = makeTenantContext({ id: T, workSystemEnabled: true });
    const name = async (reviewerId: string) => setReviewer({ db: db(), tenant, actor: await loadTaskActor(db(), tenant, admin), now: 5 }, { taskId, reviewerId, expectedWriteId: (await row("tasks", taskId)).write_id });
    expect(await name(blind)).toEqual({ ok: false, reason: "not_allowed" });
    expect(await name(admin.id)).toEqual({ ok: true });
  });

  it("neither offers nor takes a reviewer who could not approve: a Lead with no standing", async () => {
    const { taskId } = await make("description");
    const { project_id: projectId } = await row("tasks", taskId);
    const idle = await idleLead(projectId);
    const data = (await pendientes(admin, projectId)).data;
    expect(data.reviewers.map((p: any) => p.id)).toEqual([admin.id]);
    const assigned = await pendientes(admin, projectId, [["_action", "assign"], ["taskId", taskId], ["assigneeId", records.id], ["reviewerId", idle.id]]);
    expect(assigned.data).toMatchObject({ ok: false });
    const c = { db: db(), tenant: makeTenantContext({ id: T, workSystemEnabled: true }), actor: await loadTaskActor(db(), makeTenantContext({ id: T }), admin), now: 5 };
    const expectedWriteId = (await row("tasks", taskId)).write_id;
    expect(await setReviewer(c, { taskId, reviewerId: idle.id, expectedWriteId })).toEqual({ ok: false, reason: "not_allowed" });
    expect(await assignTask(c, { taskId, to: { userId: records.id, standing: "cataloguer" }, reviewerId: idle.id, expectedWriteId })).toEqual({ ok: false, reason: "not_allowed" });
    const threadId = await seedThread("description", IDS.description, admin.id);
    const filing = { kind: "records.follow-up", projectId, origin: { kind: "thread" as const, ref: threadId }, payload: { threadId }, reviewerId: idle.id };
    expect(await fileTask(c, { ...filing, subject: { type: "description", id: IDS.description } })).toEqual({ ok: false, reason: "not_allowed" });
    expect(await fileTasks(c, { kind: "records.follow-up", projectId, subjects: [{ type: "description", id: IDS.description }], origin: filing.origin, reviewerId: idle.id })).toEqual({ ok: false, reason: "not_allowed" });
  });

  it("clears a named reviewer who can no longer review the work when it is submitted, and tells whoever can", async () => {
    const lost = {
      standing: () => env.DB.prepare("UPDATE workspace_standings SET standing = NULL WHERE user_id = ?").bind(reviewer.id).run(),
      access: () => env.DB.prepare("UPDATE users SET is_records_admin = 0 WHERE id = ?").bind(reviewer.id).run(),
      nothing: async () => {},
    };
    for (const [what, lose] of Object.entries(lost).reverse()) {
      const { taskId } = await make("description", { assigneeId: records.id });
      const { project_id: projectId, write_id } = await row("tasks", taskId);
      if (what === "nothing") await seedMember(projectId, reviewer.id, "member");
      const tenant = makeTenantContext({ id: T, workSystemEnabled: true });
      expect(await setReviewer({ db: db(), tenant, actor: await loadTaskActor(db(), tenant, admin), now: 5 }, { taskId, reviewerId: reviewer.id, expectedWriteId: write_id })).toEqual({ ok: true });
      await lose();
      expect((await task(records, taskId, { intent: "submit", text: "Done." })).data).toEqual({ ok: true });
      const kept = what === "nothing";
      expect(await row("tasks", taskId)).toMatchObject({ state: "in_review", reviewer_id: kept ? reviewer.id : null, reviewer_pool: null });
      const cleared = await all("SELECT actor_user_id, from_state, to_state FROM task_events WHERE task_id = ? AND event = 'reviewer_set' AND named_user_id IS NULL", taskId);
      expect(cleared).toEqual(kept ? [] : [{ actor_user_id: records.id, from_state: "in_review", to_state: "in_review" }]);
      const told = await all("SELECT user_id FROM notification_outbox WHERE task_id = ? AND kind = 'task_in_review'", taskId);
      expect(told).toEqual([{ user_id: kept ? reviewer.id : admin.id }]);
      await env.DB.prepare("UPDATE users SET is_records_admin = 1 WHERE id = ?").bind(reviewer.id).run();
      await env.DB.prepare("UPDATE workspace_standings SET standing = 'reviewer' WHERE user_id = ?").bind(reviewer.id).run();
    }
  });

  it("ignores and clears the reviewer stored on work the stewards review, when it is given to someone", async () => {
    const tenant = makeTenantContext({ id: T, workSystemEnabled: true });
    const c = { db: db(), tenant, actor: await loadTaskActor(db(), tenant, admin), now: 5 };
    const to = { userId: reviewer.id, standing: "reviewer" as const };
    const store = (taskId: string, state: string) => env.DB.prepare("UPDATE tasks SET reviewer_id = ?, state = ? WHERE id = ?").bind(reviewer.id, state, taskId).run();
    const cleared = (taskId: string) => all("SELECT to_state FROM task_events WHERE task_id = ? AND event = 'reviewer_set' AND named_user_id IS NULL", taskId);

    const { taskId } = await make("entity");
    const { project_id: projectId } = await row("tasks", taskId);
    await seedMember(projectId, reviewer.id, "member");
    await store(taskId, "backlog");
    const given = await pendientes(admin, projectId, [["_action", "assign"], ["taskId", taskId], ["assigneeId", reviewer.id]]);
    expect(given.data).toMatchObject({ ok: true, assigned: 1 });
    expect(await row("tasks", taskId)).toMatchObject({ state: "assigned", assignee_id: reviewer.id, reviewer_id: null });
    expect(await cleared(taskId)).toEqual([{ to_state: "assigned" }]);

    // Taken over from its doer.
    const { taskId: started } = await make("entity", { assigneeId: admin.id });
    await store(started, "in_progress");
    expect(await takeOverTask(c, { taskId: started, to, note: "Yours", expectedWriteId: (await row("tasks", started)).write_id })).toEqual({ ok: true });
    expect(await row("tasks", started)).toMatchObject({ assignee_id: reviewer.id, reviewer_id: null });
    expect(await cleared(started)).toHaveLength(1);

    // On the workspace's own record the reviewer named still does not do the work.
    const { taskId: own } = await make("description");
    await store(own, "backlog");
    expect(await assignTask(c, { taskId: own, to, expectedWriteId: (await row("tasks", own)).write_id })).toEqual({ ok: false, reason: "self_review" });
    expect(await row("tasks", own)).toMatchObject({ state: "backlog", reviewer_id: reviewer.id });
  });

  it("refuses such a reviewer at filing", async () => {
    const tenant = makeTenantContext({ id: T, workSystemEnabled: true });
    const { taskId } = await make("description");
    const { project_id: projectId } = await row("tasks", taskId);
    const threadId = await seedThread("description", IDS.description, admin.id);
    const file = async (reviewerId: string) =>
      fileTask({ db: db(), tenant, actor: await loadTaskActor(db(), tenant, admin), now: 5 }, { kind: "records.follow-up", projectId, subject: { type: "description", id: IDS.description }, origin: { kind: "thread", ref: threadId }, payload: { threadId }, reviewerId });
    expect(await file(authorities.id)).toEqual({ ok: false, reason: "not_allowed" });
    expect(await file(reviewer.id)).toMatchObject({ ok: true });
  });

  it("names the stewards as the reviewers of work on a shared person before it is submitted", async () => {
    const { taskId } = await make("entity");
    const { project_id: projectId } = await row("tasks", taskId);
    expect((await pendientes(admin, projectId)).data.backlog[0].reviewer).toBe("pool");
    // A name stored before the submission is not who reviews it.
    await env.DB.prepare("UPDATE tasks SET reviewer_id = ? WHERE id = ?").bind(reviewer.id, taskId).run();
    expect((await pendientes(admin, projectId)).data.backlog[0].reviewer).toBe("pool");
    expect((await task(admin, taskId)).data).toMatchObject({ reviewer: null, reviewedByStewards: true });
    await env.DB.prepare("UPDATE tasks SET reviewer_id = NULL WHERE id = ?").bind(taskId).run();
    await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(T, IDS.entity).run();
    expect((await pendientes(admin, projectId)).data.backlog[0].reviewer).toBeNull();
  });
});

describe("a person who cannot open the record", () => {
  const NAMES = /A letter|co-test-1|Person A|ne-a00001/;
  const page = async (module: Promise<any>, user: User, search = "", tenant: Partial<Tenant> = {}) => {
    const args = { request: new Request(`https://neogranadina.fisqua.test/x${search}`), context: await ctxFor(user, tenant), params: {} };
    return (await answer(async () => (await module).loader(args))).data;
  };
  const board = (user: User, tenant: Partial<Tenant> = {}) => page(import("../../app/routes/_auth.tablero"), user, "", tenant);
  const cardsOf = (data: any) => data.columns.flatMap((c: any) => c.cards);

  it("is given the task on the work board and in the backlog without the record's name or a link", async () => {
    const made = await make("description");
    await make("entity");
    const { project_id: projectId } = await row("tasks", made.taskId);
    await seedMember(projectId, plain.id, "member");
    const backlog = await import("../../app/routes/_auth.projects.$id.pendientes");
    const listed: any = await backlog.loader({ request: new Request("https://neogranadina.fisqua.test/x"), context: await ctxFor(plain), params: { id: projectId } } as any);
    for (const cards of [cardsOf(await board(plain)), listed.backlog]) {
      expect(cards).toHaveLength(2);
      for (const c of cards) expect(c).toMatchObject({ href: null, record: { label: null, hidden: true } });
      expect(JSON.stringify(cards)).not.toMatch(NAMES);
    }
    const seen = cardsOf(await board(admin));
    expect(seen.map((c: any) => c.record.label).sort()).toEqual(["co-test-1", "ne-a00001 · Person A"]);
    expect(seen.every((c: any) => c.href === `/tareas/${c.task.id}` && !c.record.hidden)).toBe(true);
    // An admin of one area has the name of what they open, and only that.
    await seedMember(projectId, records.id, "member");
    expect(cardsOf(await board(records)).map((c: any) => c.record.label).sort()).toEqual(["co-test-1", null]);
  });

  it("is given the task on the volume board without the record's name", async () => {
    const { taskId } = await make("description");
    const { project_id: projectId } = await row("tasks", taskId);
    await seedMember(projectId, plain.id, "member");
    const volumeId = await seedVolume({ projectId, referenceCode: "co-test-1", descriptionId: IDS.description });
    await holdVolume(projectId, volumeId, 1);
    await env.DB.prepare("UPDATE tasks SET volume_description_id = ? WHERE id = ?").bind(IDS.description, taskId).run();
    const listed = async (user: User) => (await page(import("../../app/routes/_auth.volumenes"), user)).board.rows.flatMap((r: any) => r.tasks);
    expect(await listed(admin)).toMatchObject([{ href: `/tareas/${taskId}`, record: { label: "co-test-1" } }]);
    expect(await listed(plain)).toMatchObject([{ href: null, record: { label: null, hidden: true } }]);
  });

  it("is given no name by the board of another workspace, where they have a grant", async () => {
    await shareFederation();
    await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 1 WHERE id = ?").bind(OTHER).run();
    onTestFinished(async () => void (await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 0 WHERE id = ?").bind(OTHER).run()));
    const { taskId } = await make("description");
    const { project_id: projectId } = await row("tasks", taskId);
    for (const [who, label] of [[plain, null], [records, "co-test-1"]] as const) {
      await seedMember(projectId, who.id, "member");
      await insertRow("federation_memberships", { id: `m-${who.id}`, user_id: who.id, federation_id: makeTenantContext().federationId, role: "staff", created_at: 1 });
      const there = cardsOf(await board({ ...who, worksInEveryArea: true }, { id: OTHER, slug: "second-tenant" }));
      expect(there).toHaveLength(1);
      expect(there[0].record.label).toBe(label);
      expect(there[0].href === null).toBe(label === null);
    }
  });

  it("is told of the work they hold, without the record, and given no review they could not do", async () => {
    const { taskId } = await make("description", { assigneeId: records.id });
    const { project_id: projectId } = await row("tasks", taskId);
    const without = { ...records, isRecordsAdmin: false };
    const [mine] = (await page(import("../../app/routes/_auth.mi-trabajo"), without)).toDo;
    expect(mine).toMatchObject({ href: null, record: { label: null, hidden: true } });
    expect((await task(records, taskId, { intent: "submit", text: "Done." })).data).toEqual({ ok: true });

    // Unnamed work of the standing project is for its members of Reviewer standing, whatever volume the record is of.
    await env.DB.prepare("UPDATE tasks SET volume_description_id = ? WHERE id = ?").bind(IDS.description, taskId).run();
    await seedMember(projectId, reviewer.id, "member");
    const review = async (user: User) => {
      const { named, open } = await page(import("../../app/routes/_auth.por-revisar"), user);
      const home = await loadHomeWork(new Request("https://neogranadina.fisqua.test/"), (await ctxFor(user)) as any);
      return [[...named, ...open].map((c: any) => c.task.id), home.toReview];
    };
    expect(await review(reviewer)).toEqual([[taskId], 1]);
    expect(await review({ ...reviewer, isRecordsAdmin: false })).toEqual([[], 0]);
    // A Lead reviews the project's work, and is given none without a standing, when they could not approve it.
    const lead = await idleLead(projectId);
    expect(await review({ ...lead, standing: "cataloguer" })).toEqual([[taskId], 1]);
    expect(await review(lead)).toEqual([[], 0]);
    await env.DB.prepare("UPDATE tasks SET reviewer_id = ? WHERE id = ?").bind(lead.id, taskId).run();
    expect(await review(lead)).toEqual([[], 0]);
  });

  it("is not told the record's name by the digest", async () => {
    const digest = async () => {
      const sent: string[] = [];
      await runNotificationSweep(db(), { now: Date.now() + 60_000, hostSuffix: ".fisqua.test", appConfig: { appName: "Fisqua", senderEmail: "noreply@example.test" }, sendEmail: async (_to, _subject, html) => void sent.push(html) });
      return sent;
    };
    await env.DB.prepare("UPDATE users SET locale = 'en', digest_frequency = '15min'").run();
    const { taskId } = await make("description", { assigneeId: records.id });
    const [opens] = await digest();
    expect(opens).toContain(`/tareas/${taskId}"`);
    expect(opens).toContain("Follow-up on a comment · A letter".replace("A letter", "co-test-1 · A letter"));

    const other = await make("description", { assigneeId: records.id });
    await env.DB.prepare("UPDATE users SET is_records_admin = 0, last_digest_at = NULL WHERE id = ?").bind(records.id).run();
    const [closed] = await digest();
    expect(closed).toContain("Follow-up on a comment · a record you can&#39;t open");
    expect(closed).not.toContain(other.taskId);
    expect(closed).not.toMatch(NAMES);
  });

  it("is given no name of a record another workspace took or another federation has, on a query's card either", async () => {
    const labels = async (kind: string) => [...(await kindOf(kind)!.labelSubjects!(db(), T, [IDS.entity, IDS.place])).keys()].sort();
    const kinds = ["authorities.follow-up", "authorities.reading", "authorities.name-form"];
    for (const kind of kinds) expect(await labels(kind)).toEqual([IDS.entity, IDS.place]);
    await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(OTHER, IDS.entity).run();
    const { federation_id: elsewhere } = await row("tenants", OTHER);
    await env.DB.prepare("UPDATE places SET federation_id = ? WHERE id = ?").bind(elsewhere, IDS.place).run();
    for (const kind of kinds) expect(await labels(kind)).toEqual([]);
  });

  it("is told apart in the filter from the other follow-ups, by the area", async () => {
    const { kinds } = await board(admin);
    const keys = kinds.filter((k: any) => k.kind.endsWith(".follow-up")).map((k: any) => k.labelKey);
    for (const [lng, expected] of [["en", ["Follow-up on a comment (records)", "Follow-up on a comment (authorities)"]], ["es", ["Seguimiento a un comentario (registros)", "Seguimiento a un comentario (autoridades)"]]] as const) {
      const t = await emailTranslator(lng);
      expect(keys.map((k: string) => t(k))).toEqual(expected);
      const all = kinds.map((k: any) => t(k.labelKey));
      expect(new Set(all).size).toBe(all.length);
      expect(t("work:kind.records.follow-up")).toBe(t("work:kind.authorities.follow-up"));
    }
  });

  it("is not kept from My work by how much was sent back", async () => {
    const { taskId } = await make("description", { assigneeId: records.id });
    const { project_id: projectId } = await row("tasks", taskId);
    for (let i = 0; i < 120; i += 1) {
      const id = await seedTaskRow({ projectId, originUserId: admin.id, kind: "records.follow-up", subjectType: "description", subjectId: IDS.description, assigneeId: records.id, state: "sent_back", reviewRequired: true, reviewOutcome: "sent_back" });
      await insertRow("task_events", { id: `e-${i}`, task_id: id, event: "sent_back", actor_user_id: reviewer.id, from_state: "in_review", to_state: "sent_back", note: `Note ${i}`, created_at: i });
    }
    const data = await page(import("../../app/routes/_auth.mi-trabajo"), records);
    expect(Object.keys(data.sentBack)).toHaveLength(120);
  });
});

describe("the task's page", () => {
  it("gives the record and the thread, and takes what was done to review; the approval resolves the thread", async () => {
    const { threadId, taskId } = await make("description", { assigneeId: records.id });
    const page = (await task(records, taskId)).data;
    expect(page).toMatchObject({ page: "follow-up", record: { name: "A letter", code: "co-test-1", href: "/admin/descriptions/d-a" }, thread: { id: threadId, comments: [{ body: "Is the date right?" }] }, may: { answer: true, review: false, take: false } });
    expect((await task(records, taskId, { intent: "submit", text: "  " })).data).toMatchObject({ ok: false, reason: "invalid_result" });
    expect((await task(records, taskId, { intent: "submit", text: "Corrected the date." })).data).toEqual({ ok: true });
    expect(await row("tasks", taskId)).toMatchObject({ state: "in_review", result: JSON.stringify({ text: "Corrected the date." }) });
    expect((await row("comments", threadId)).resolved_at).toBeNull();
    expect((await task(reviewer, taskId)).data).toMatchObject({ result: "Corrected the date.", may: { review: true } });
    expect((await task(reviewer, taskId, { intent: "send_back", note: "And the place?" })).data).toEqual({ ok: true });
    expect((await task(records, taskId)).data.notes).toMatchObject([{ event: "sent_back", note: "And the place?", by: "Reviewer" }]);
    expect((await task(records, taskId, { intent: "submit", text: "Both corrected." })).data).toEqual({ ok: true });
    expect((await task(reviewer, taskId, { intent: "approve" })).data).toEqual({ ok: true });
    expect(await row("tasks", taskId)).toMatchObject({ state: "done" });
    const thread = await row("comments", threadId);
    expect([thread.resolved_by, thread.resolved_at]).toEqual([reviewer.id, (await row("tasks", taskId)).closed_at]);
  });

  it("resolves the thread at once when no review is needed, by the person who did the work", async () => {
    const { threadId, taskId } = await make("description", { assigneeId: reviewer.id });
    expect((await task(reviewer, taskId, { intent: "submit", text: "Done." })).data).toEqual({ ok: true });
    expect(await row("tasks", taskId)).toMatchObject({ state: "done", review_required: 0 });
    expect((await row("comments", threadId)).resolved_by).toBe(reviewer.id);
  });

  it("names no reviewer to a steward whose own work needs no review", async () => {
    // The admin of the federation's lead workspace is a steward.
    await shareFederation();
    const steward = { ...admin, standing: "reviewer" } as User;
    const { taskId } = await make("entity", { assigneeId: admin.id });
    await env.DB.prepare("UPDATE tasks SET reviewer_id = ? WHERE id = ?").bind(reviewer.id, taskId).run();
    expect((await task(steward, taskId)).data).toMatchObject({ reviewWaived: true, reviewedByStewards: false, reviewer: null });
    // Work someone else holds is the stewards' to review, whoever looks at it.
    const { taskId: other } = await make("entity", { assigneeId: authorities.id });
    expect((await task(steward, other)).data).toMatchObject({ reviewedByStewards: true, reviewer: null });
  });

  it("sends work on a shared person to the stewards", async () => {
    const { taskId } = await make("entity", { assigneeId: reviewer.id });
    expect((await task(reviewer, taskId, { intent: "submit", text: "Done." })).data).toEqual({ ok: true });
    expect(await row("tasks", taskId)).toMatchObject({ state: "in_review", steward_required: 1 });
  });

  it("tells only the stewards who could approve it that it waits for review", async () => {
    const steward = await createTestUser({ tenantId: OTHER, name: "Steward" });
    const idle = await createTestUser({ tenantId: OTHER, name: "Idle steward" });
    for (const u of [steward, idle]) await insertRow("federation_memberships", { id: crypto.randomUUID(), user_id: u.id, federation_id: DEFAULT_TEST_FEDERATION_ID, role: "steward", created_at: 1 });
    await insertRow("workspace_standings", { tenant_id: T, user_id: idle.id, standing: null, set_at: 1 });
    const { taskId } = await make("entity", { assigneeId: authorities.id });
    await env.DB.prepare("UPDATE workspace_standings SET standing = NULL WHERE user_id = ?").bind(admin.id).run();
    expect((await task(authorities, taskId, { intent: "submit", text: "Done." })).data).toEqual({ ok: true });
    expect(await all("SELECT user_id FROM notification_outbox WHERE task_id = ? AND kind = 'task_in_review'", taskId)).toEqual([{ user_id: steward.id }]);
  });

  it("opens for whoever opens the record, and for no one else", async () => {
    const { taskId } = await make("description", { assigneeId: records.id });
    expect((await task(admin, taskId)).status).toBe(200);
    for (const user of [plain, authorities, { ...plain, standing: "volunteer" as const }]) expect((await task(user, taskId)).status).toBe(404);
    expect((await task(plain, taskId, { intent: "submit", text: "Done." })).status).toBe(404);
    expect((await task(admin, taskId, undefined, { workSystemEnabled: false })).status).toBe(404);
    const other = await make("entity");
    expect((await task(admin, other.taskId, undefined, { authoritiesEnabled: false })).status).toBe(404);
  });

  it("is linked, named by its record, wherever it opens for the reader", async () => {
    const made = [await make("description"), await make("repository"), await make("entity")];
    const workspace = { id: T, slug: "neogranadina", name: "N", origin: "https://neogranadina.fisqua.test", current: true, seesAll: true };
    const cards = await taskCards(db(), { userId: admin.id, workspaces: [workspace] }, { states: ["backlog"], limit: 50 }, { now: 10 });
    const byId = new Map(cards.map((c) => [c.task.id, c]));
    expect(made.map((m) => byId.get(m.taskId)?.href)).toEqual(made.map((m) => `/tareas/${m.taskId}`));
    const opens = async (user: User) => openableTasks(db(), await ctxFor(user), cards);
    expect([...(await opens(admin))].sort()).toEqual(made.map((m) => m.taskId).sort());
    expect([...(await opens(records))].sort()).toEqual([made[0].taskId, made[1].taskId].sort());
    expect((await opens(plain)).size).toBe(0);
  });

  it("asks for the records and the tasks by their ids, and never goes through the projects", async () => {
    const made = [await make("description"), await make("repository"), await make("entity"), await make("place")];
    const pair = await seedTaskRow({ projectId: (await row("tasks", made[2].taskId)).project_id, originUserId: admin.id, kind: "authorities.duplicate-pair", subjectType: "entity-pair", subjectId: pairSubject("entity", IDS.entity, "ent-b").id, state: "backlog" });
    // The admin of the federation's lead workspace is a steward.
    await shareFederation();
    const { db: recorded, statements } = recordingD1();
    const cards = [...made.map((m) => m.taskId), pair].map((id) => ({ task: { id }, href: `/tareas/${id}` }));
    expect((await openableTasks(drizzle(recorded), await ctxFor(admin), cards)).size).toBeGreaterThanOrEqual(4);
    const plans = await Promise.all(statements.map(async (s) => (await env.DB.prepare(`EXPLAIN QUERY PLAN ${s.sql}`).bind(...Array(s.binds).fill("[]")).all<{ detail: string }>()).results.map((r) => r.detail)));
    const details = plans.flat();
    for (const table of ["descriptions", "repositories", "entities", "places", "tasks"]) {
      const used = details.filter((d) => new RegExp(`^(SEARCH|SCAN) ${table}\\b`).test(d));
      expect(used.length, table).toBeGreaterThan(0);
      for (const d of used) expect(d).toMatch(new RegExp(`^SEARCH ${table} USING (COVERING )?INDEX sqlite_autoindex_${table}_1 \\(id=\\?\\)`));
    }
    expect(details.filter((d) => /SCAN (projects|tenants|users)\b/.test(d))).toEqual([]);
  });
});

// @version v0.12.0
