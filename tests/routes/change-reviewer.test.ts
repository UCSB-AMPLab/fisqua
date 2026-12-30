/**
 * Tests — changing the reviewer of a task that waits for review
 *
 * This suite drives the address behind "Change reviewer"
 * (`/api/tasks/:taskId/reviewer`) and what the pages say of the reviewer
 * named. It pins that:
 *
 *   - the project's Lead and the admins are offered the people who can
 *     review the task now, and nobody else is offered anything: a merge
 *     only by those who settle authority records, a segmentation only by
 *     members of a project holding the volume and workspace admins, a
 *     query or a page check never by a person who is only a volunteer;
 *   - a volunteer who also administers the area, or who leads the project
 *     and opens the records, reviews the creation of descriptions, page
 *     checks and follow-ups like anyone else, is offered as their
 *     reviewer and is told, and finishes a follow-up they were given;
 *   - a person of that list is named, and told so; anyone can be left to
 *     review it; someone outside the list and a task changed meanwhile
 *     are refused;
 *   - work the federation's stewards review has no such action;
 *   - a page, and the project's backlog, say when the person named can no
 *     longer review the task, to those who can change it;
 *   - the backlog lists no work whose page does not open for the person
 *     and which they may not assign, and never a proposal of another
 *     person, nor work of a kind the workspace does not have; what it
 *     lists is not counted again;
 *   - an area's admin changes it on the task's own page without belonging
 *     to the project;
 *   - the reads of the backlog do not grow with the reviewers named;
 *   - a kind the workspace does not have has no action and is in no
 *     review queue;
 *   - work with no reviewer named is in To review and in Home's count for
 *     a Reviewer outside its project who can approve it;
 *   - a query is shown as the stewards' when any of its records is shared
 *     in the workspace's own federation.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER } from "../helpers/db";
import { countingD1 } from "../helpers/counting-d1";
import { createTestUser } from "../helpers/auth";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { holdVolume, seedEntry, seedMember, seedProject, seedRepository, seedVolume } from "../helpers/project-volumes";
import { envCtx, seedTaskRow, writeIdOf } from "../helpers/task-envelope";
import { grantContext, impersonationContext, tenantContext, userContext, type Tenant, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { pairSubject } from "../../app/lib/tasks/kinds/duplicate.server";
import { assignTask } from "../../app/lib/tasks/envelope.server";
import { peopleFor } from "../../app/lib/tasks/cards";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { fileQuery } from "../../app/lib/queries/file.server";
import { loadHomeWork } from "../../app/lib/work-pages.server";

const run = (query: string, ...binds: unknown[]) => env.DB.prepare(query).bind(...binds).run();
const all = async (query: string, ...binds: unknown[]) => (await env.DB.prepare(query).bind(...binds).all<Record<string, any>>()).results;

/** What the workspace has other than the usual, and the database a request reads. */
let has: Partial<Tenant>;
let database: D1Database;

async function ctxFor(user: User) {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true, authoritiesEnabled: true, volunteersEnabled: true, ...has }));
  ctx.set(grantContext, null);
  ctx.set(impersonationContext, null);
  (ctx as any).cloudflare = { env: { ...env, DB: database } };
  await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any, async () => new Response(null));
  return ctx;
}

async function call(module: Promise<any>, user: User, params: Record<string, string>, form?: Record<string, string>, search = ""): Promise<{ status: number; data: any }> {
  const request = new Request(`https://neogranadina.fisqua.test/x${search}`, form ? { method: "POST", body: new URLSearchParams(form) } : {});
  try {
    const page = await module;
    const out = await (form ? page.action : page.loader)({ request, context: await ctxFor(user), params });
    return out instanceof Response ? { status: out.status, data: await out.json() } : { status: 200, data: out };
  } catch (e) {
    if (e instanceof Response) return { status: e.status, data: null };
    throw e;
  }
}

const people = async (user: User, taskId: string) => {
  const out = await call(import("../../app/routes/api.tasks.$taskId.reviewer"), user, { taskId });
  return out.status === 200 ? out.data.people.map((p: any) => p.name).sort() : out.status;
};
const change = async (user: User, taskId: string, reviewerId: string, writeId?: string) =>
  call(import("../../app/routes/api.tasks.$taskId.reviewer"), user, { taskId }, { reviewerId, writeId: writeId ?? (await writeIdOf(taskId)) });
const taskPage = async (user: User, taskId: string) => (await call(import("../../app/routes/_auth.tareas.$taskId"), user, { taskId })).data;
const backlog = async (user: User, projectId: string) => (await call(import("../../app/routes/_auth.projects.$id.pendientes"), user, { id: projectId })).data;
const toReview = async (user: User): Promise<[string[], number]> => {
  const { named, open } = (await call(import("../../app/routes/_auth.por-revisar"), user, {})).data;
  const home = await loadHomeWork(new Request("https://neogranadina.fisqua.test/"), (await ctxFor(user)) as any);
  return [[...named, ...open].map((c: any) => c.task.id), home.toReview ?? 0];
};

let lead: User, doer: User, member: User, outside: User, settles: User, admin: User, volunteer: User;
let projectId: string;

async function person(name: string, standing: User["standing"], flags: Partial<User> = {}): Promise<User> {
  const { id, email } = await createTestUser({ name, isAdmin: flags.isAdmin });
  await run("UPDATE users SET is_records_admin = ?, is_authorities_admin = ?, is_digitization_admin = ?, is_collab_admin = ? WHERE id = ?", flags.isRecordsAdmin ? 1 : 0, flags.isAuthoritiesAdmin ? 1 : 0, flags.isDigitizationAdmin ? 1 : 0, flags.isCollabAdmin ? 1 : 0, id);
  await run("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, ?, 1)", T, id, standing);
  return makeUserContext({ id, email, name, standing, ...flags });
}

beforeAll(applyMigrations);
beforeEach(async () => {
  has = {};
  database = env.DB;
  await cleanDatabase();
  await run("UPDATE tenants SET crowdsourcing_enabled = 1, volunteers_enabled = 1 WHERE id = ?", T);
  lead = await person("Lead", "cataloguer");
  doer = await person("Doer", "cataloguer");
  member = await person("Member", "reviewer");
  outside = await person("Outside", "reviewer");
  settles = await person("Settles", "reviewer", { isAuthoritiesAdmin: true, isRecordsAdmin: true });
  admin = await person("Admin", "cataloguer", { isAdmin: true });
  volunteer = await person("Volunteer", "volunteer");
  projectId = await seedProject(lead.id);
  await seedMember(projectId, lead.id, "lead");
  for (const u of [doer, member]) await seedMember(projectId, u.id, "member");
});

const inReview = (over: Record<string, unknown>) =>
  seedTaskRow(Object.assign({ projectId, originUserId: lead.id, assigneeId: doer.id, state: "in_review", reviewRequired: true }, over) as any);

async function segmentation(reviewerId: string | null = null) {
  const volumeId = await seedVolume({ projectId, status: "segmented" });
  await holdVolume(projectId, volumeId, 1);
  const id = await inReview({ kind: "cataloguing.segmentation", subjectType: "volume", subjectId: volumeId, reviewerId });
  await run("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, 'volume', ?, 'work')", id, volumeId);
  return id;
}

async function pair(answer: "merge" | "unsure", over: Record<string, unknown> = {}) {
  const make = async (displayName: string) => (await createTestEntity({ entityCode: `ne-${crypto.randomUUID().slice(0, 6)}`, displayName })).id;
  const [a, b] = [await make("Person A"), await make("Person B")];
  await run("UPDATE entities SET tenant_id = ? WHERE id IN (?, ?)", T, a, b);
  const result = answer === "merge" ? { answer, survivorId: a, evidence: { facts: [], cited: [] } } : { answer };
  return inReview({ kind: "authorities.duplicate-pair", subjectType: "entity-pair", subjectId: pairSubject("entity", a, b).id, result: JSON.stringify(result), ...over });
}

/** Gives the person's record to another federation. */
const moveElsewhere = (entityId: string) => run("UPDATE entities SET federation_id = (SELECT federation_id FROM tenants WHERE id = ?) WHERE id = ?", OTHER, entityId);

const TEXT = "Pleito de Pedro Gove contra Juan Gove.";
async function query(targets?: unknown[]) {
  const repositoryId = await seedRepository();
  const referenceCode = `co-test-${crypto.randomUUID().slice(0, 6)}`;
  const d = await createTestDescription({ repositoryId, referenceCode, scopeContent: TEXT });
  const own = [{ recordType: "description", id: d.id, referenceCode, field: "scope_content", passage: "Pedro Gove", currentValue: TEXT }];
  const out = await fileQuery(envCtx(null, { kinds: TASK_KINDS, tenant: { authoritiesEnabled: true } }), {
    queryKind: targets ? "name-form" : "reading",
    projectId,
    payload: { targets: targets ?? own },
    origin: { kind: "program", label: "Test" },
    originUserId: lead.id,
  });
  if (!out.ok) throw new Error(JSON.stringify(out));
  return out.taskId;
}

async function followUp(over: Record<string, unknown> = {}) {
  const d = await createTestDescription({ repositoryId: await seedRepository(), referenceCode: "co-test-2" });
  return inReview({ kind: "records.follow-up", subjectId: d.id, result: JSON.stringify({ text: "Done." }), ...over });
}

const pageCheck = () => inReview({ kind: "capture.page-check", subjectType: "page_check", subjectId: crypto.randomUUID() });

describe("changing who reviews a task", () => {
  it("offers the people who can review the task now, to the Lead and the admins only", async () => {
    const id = await segmentation(member.id);
    // Outside belongs to no project holding the volume; the admin opens it without belonging to one.
    expect(await people(lead, id)).toEqual(["Admin", "Lead", "Member"]);
    expect(await people(admin, id)).toEqual(["Admin", "Lead", "Member"]);
    for (const u of [doer, member, outside]) expect(await people(u, id)).toBe(403);
    await run("UPDATE workspace_standings SET standing = NULL WHERE user_id = ?", member.id);
    expect(await people(lead, id)).toEqual(["Admin", "Lead"]);
  });

  it("offers the same people for the description of an entry", async () => {
    const volumeId = await seedVolume({ projectId, status: "approved" });
    await holdVolume(projectId, volumeId, 1);
    const id = await inReview({ kind: "cataloguing.description", subjectType: "entry", subjectId: await seedEntry(volumeId, 0, "described") });
    expect(await people(lead, id)).toEqual(["Admin", "Lead", "Member"]);
  });

  it("offers a merge only to those who may apply it", async () => {
    expect(await people(lead, await pair("merge"))).toEqual(["Admin", "Settles"]);
    expect(await people(lead, await pair("unsure"))).toEqual(["Admin", "Lead", "Member", "Outside", "Settles"]);
  });

  it("offers a follow-up only to those who open its record", async () => {
    expect(await people(lead, await followUp())).toEqual(["Admin", "Settles"]);
  });

  it("offers a query or a page check to no one who is only a volunteer", async () => {
    const id = await query();
    await run("UPDATE tasks SET state = 'in_review', review_required = 1, assignee_id = ?, assigned_by = ?, assigned_at = 1, result = '{}' WHERE id = ?", doer.id, lead.id, id);
    await seedMember(projectId, volunteer.id, "lead");
    expect(await people(lead, id)).toEqual(["Admin", "Lead", "Member", "Outside", "Settles"]);
    await run("UPDATE tasks SET reviewer_id = ? WHERE id = ?", volunteer.id, id);
    expect((await taskPage(lead, id)).reviewerChange).toMatchObject({ name: "Volunteer", cannot: true });
    has = { digitizationEnabled: true };
    expect(await people(lead, await pageCheck())).toEqual(["Admin", "Lead", "Member", "Outside", "Settles"]);
  });

  it("does not name a Lead who is only a volunteer as the first reviewer of work whose approval would be refused to them", async () => {
    const id = await query();
    await seedMember(projectId, volunteer.id, "lead");
    const by = { userId: admin.id, standing: "cataloguer" as const, tenantId: T, isWorkspaceAdmin: true, areaAdmin: new Set<never>(), leadOf: new Set<string>(), isSteward: false };
    const give = async (taskId: string, reviewerId: string) =>
      assignTask(envCtx(by, { kinds: TASK_KINDS, tenant: { authoritiesEnabled: true, volunteersEnabled: true } }), { taskId, to: { userId: doer.id, standing: "cataloguer" }, reviewerId, expectedWriteId: await writeIdOf(taskId) });
    // The project's backlog offers them to do the query, and not to review it.
    const page = (await call(import("../../app/routes/_auth.projects.$id.pendientes"), lead, { id: projectId })).data as any;
    const offers = (list: any[], openTo: any) => peopleFor(list, [page.backlog[0].task.kind], openTo).some((p: any) => p.id === volunteer.id);
    expect([page.backlog.length, offers(page.assignees, page.openTo), offers(page.reviewers, page.reviewersOf)]).toEqual([1, true, false]);
    expect((await give(id, volunteer.id)).ok).toBe(false);
    expect((await give(id, member.id)).ok).toBe(true);
    // A segmentation is approved in the volume's viewer, which admits the project's Lead.
    const volumeId = await seedVolume({ projectId });
    await holdVolume(projectId, volumeId, 1);
    const seg = await seedTaskRow({ projectId, originUserId: lead.id, kind: "cataloguing.segmentation", subjectType: "volume", subjectId: volumeId });
    expect((await give(seg, volunteer.id)).ok).toBe(true);
  });

  it("gives To review to a steward of the federation who is a volunteer in the workspace", async () => {
    const open = async () => (await call(import("../../app/routes/_auth.por-revisar"), volunteer, {})).status;
    expect(await open()).toBe(403);
    await run("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) SELECT 'fm-v', ?, federation_id, 'steward', 1 FROM tenants WHERE id = ?", volunteer.id, T);
    expect(await open()).toBe(200);
  });

  it("offers a volunteer who administers the area, or leads the project and opens the record, and gives them the review", async () => {
    has = { digitizationEnabled: true };
    const records = await person("Records volunteer", "volunteer", { isRecordsAdmin: true });
    const digitization = await person("Digitization volunteer", "volunteer", { isDigitizationAdmin: true });
    const leading = await person("Leading volunteer", "volunteer", { isRecordsAdmin: true });
    await seedMember(projectId, leading.id, "lead");
    const promotion = await inReview({ kind: "cataloguing.promotion", subjectType: "volume", subjectId: await seedVolume({ projectId, status: "approved" }) });
    const given: [User, string][] = [[records, promotion], [digitization, await pageCheck()], [leading, await followUp()]];
    for (const [user, id] of given) {
      expect(await people(lead, id)).toContain(user.name);
      expect((await toReview(user))[0]).toContain(id);
      expect(await change(lead, id, user.id)).toEqual({ status: 200, data: { ok: true } });
      expect(await all("SELECT user_id, kind FROM notification_outbox WHERE task_id = ?", id)).toEqual([{ user_id: user.id, kind: "task_in_review" }]);
      expect((await toReview(user))[0]).toContain(id);
    }
    expect((await taskPage(leading, given[2][1])).may.review).toBe(true);
    const out = await call(import("../../app/routes/_auth.tareas.$taskId"), leading, { taskId: given[2][1] }, { intent: "approve", writeId: await writeIdOf(given[2][1]) });
    expect(out).toEqual({ status: 200, data: { ok: true } });
  });

  it("lets a volunteer finish a follow-up they were given before", async () => {
    const leading = await person("Leading volunteer", "volunteer", { isRecordsAdmin: true });
    const id = await followUp({ state: "assigned", assigneeId: leading.id, reviewRequired: null, result: null });
    const out = await call(import("../../app/routes/_auth.tareas.$taskId"), leading, { taskId: id }, { intent: "submit", text: "Done.", writeId: await writeIdOf(id) });
    expect(out).toEqual({ status: 200, data: { ok: true } });
    expect(await all("SELECT state FROM tasks WHERE id = ?", id)).toEqual([{ state: "in_review" }]);
  });

  it("names the person chosen, who is told, or leaves the task to anyone", async () => {
    const id = await segmentation(member.id);
    expect(await change(lead, id, admin.id)).toEqual({ status: 200, data: { ok: true } });
    expect(await all("SELECT reviewer_id, state FROM tasks WHERE id = ?", id)).toEqual([{ reviewer_id: admin.id, state: "in_review" }]);
    expect(await all("SELECT user_id, kind FROM notification_outbox WHERE task_id = ?", id)).toEqual([{ user_id: admin.id, kind: "task_in_review" }]);
    expect(await all("SELECT event FROM activity_log WHERE project_id = ?", projectId)).toEqual([{ event: "assignment_changed" }]);
    expect(await change(lead, id, "")).toEqual({ status: 200, data: { ok: true } });
    expect(await all("SELECT reviewer_id FROM tasks WHERE id = ?", id)).toEqual([{ reviewer_id: null }]);
  });

  it("refuses someone who cannot review it, a person who may not change it and a task changed meanwhile", async () => {
    const id = await segmentation(member.id);
    // Refused for the person chosen, and not for the one who asks.
    expect(await change(lead, id, outside.id)).toEqual({ status: 403, data: expect.objectContaining({ ok: false, reason: "cannot" }) });
    expect(await change(lead, id, doer.id)).toEqual({ status: 403, data: expect.objectContaining({ ok: false, reason: "cannot" }) });
    expect(await change(member, id, "")).toEqual({ status: 403, data: expect.objectContaining({ ok: false, reason: "not_allowed" }) });
    expect(await change(lead, id, "", "stale")).toEqual({ status: 409, data: expect.objectContaining({ ok: false, reason: "changed" }) });
    expect(await all("SELECT reviewer_id FROM tasks WHERE id = ?", id)).toEqual([{ reviewer_id: member.id }]);
  });

  it("writes nothing when the same person, or no one again, is chosen", async () => {
    const id = await segmentation(member.id);
    const state = async () => [await all("SELECT * FROM tasks WHERE id = ?", id), await all("SELECT * FROM task_events WHERE task_id = ?", id), await all("SELECT * FROM notification_outbox"), await all("SELECT * FROM activity_log")];
    const before = await state();
    expect(await change(lead, id, member.id)).toEqual({ status: 200, data: { ok: true } });
    expect(await state()).toEqual(before);
    expect((await change(lead, id, member.id, "stale")).status).toBe(409);
    const open = await segmentation();
    const written = await writeIdOf(open);
    expect(await change(lead, open, "")).toEqual({ status: 200, data: { ok: true } });
    expect(await writeIdOf(open)).toBe(written);
  });

  it("keeps offering the person named while they can approve it, whatever their part", async () => {
    const id = await segmentation(member.id);
    await run("UPDATE workspace_standings SET standing = 'cataloguer' WHERE user_id = ?", member.id);
    expect(await people(lead, id)).toEqual(["Admin", "Lead", "Member"]);
    expect(await people(lead, await segmentation())).toEqual(["Admin", "Lead"]);
    await run("DELETE FROM project_members WHERE user_id = ?", member.id);
    expect(await people(lead, id)).toEqual(["Admin", "Lead"]);
  });

  it("offers the creation of descriptions to a records admin, who reviews it whoever is named", async () => {
    await person("Records", "cataloguer", { isRecordsAdmin: true });
    const id = await inReview({ kind: "cataloguing.promotion", subjectType: "volume", subjectId: await seedVolume({ projectId, status: "approved" }) });
    expect(await people(lead, id)).toContain("Records");
  });

  it("is not offered on a kind the workspace does not have, whose work is in no queue either", async () => {
    const id = await pair("unsure");
    expect((await toReview(settles))[0]).toEqual([id]);
    has = { authoritiesEnabled: false };
    expect(await people(lead, id)).toBe(403);
    expect((await change(lead, id, settles.id)).status).toBe(403);
    expect(await backlog(lead, projectId)).toMatchObject({ waiting: [], reviewerChanges: {} });
    expect(await toReview(settles)).toEqual([[], 0]);
  });

  it("lists no query on an authority record once the workspace has no authorities", async () => {
    const entity = await createTestEntity({ entityCode: "ne-own003", displayName: "Pedro Gove" });
    await run("UPDATE entities SET tenant_id = ? WHERE id = ?", T, entity.id);
    const id = await query([{ recordType: "entity", id: entity.id, referenceCode: "ne-own003", field: "display_name", currentValue: "Pedro Gove" }]);
    await run("UPDATE tasks SET state = 'in_review', review_required = 1, assignee_id = ?, assigned_by = ?, assigned_at = 1, result = '{}' WHERE id = ?", doer.id, lead.id, id);
    expect((await backlog(lead, projectId)).waiting.map((c: any) => c.task.id)).toEqual([id]);
    has = { authoritiesEnabled: false };
    expect((await backlog(lead, projectId)).waiting).toEqual([]);
  });

  it("is not offered on work the stewards review, nor before the work is submitted", async () => {
    const pooled = await pair("unsure", { reviewerPool: "federation_stewards", stewardRequired: true });
    expect(await people(lead, pooled)).toBe(403);
    expect((await taskPage(admin, pooled)).reviewerChange).toBeNull();
    const started = await pair("unsure", { state: "in_progress", reviewRequired: null });
    expect(await people(lead, started)).toBe(403);
    expect((await taskPage(admin, started)).reviewerChange).toBeNull();
  });

  it("says on the page when the person named can no longer review it, to those who can change it", async () => {
    const id = await pair("merge", { reviewerId: settles.id });
    expect((await taskPage(lead, id)).reviewerChange).toMatchObject({ taskId: id, name: "Settles", cannot: false });
    await run("UPDATE users SET is_authorities_admin = 0 WHERE id = ?", settles.id);
    expect((await taskPage(lead, id)).reviewerChange).toMatchObject({ name: "Settles", cannot: true });
    expect((await taskPage({ ...settles, isAuthoritiesAdmin: false }, id)).reviewerChange).toBeNull();
  });

  it("says it in the volume viewer and in the entry's editor too", async () => {
    const volumeId = await seedVolume({ projectId, status: "segmented" });
    await holdVolume(projectId, volumeId, 1);
    const entryId = await seedEntry(volumeId, 0, "described");
    await inReview({ kind: "cataloguing.segmentation", subjectType: "volume", subjectId: volumeId, reviewerId: outside.id });
    await inReview({ kind: "cataloguing.description", subjectType: "entry", subjectId: entryId, reviewerId: member.id });
    const viewer = async (user: User) => (await call(import("../../app/routes/_auth.viewer.$projectId.$volumeId"), user, { projectId, volumeId })).data;
    const editor = async (user: User) => (await call(import("../../app/routes/_auth.description.$projectId.$entryId"), user, { projectId, entryId })).data;
    expect((await viewer(lead)).reviewerChange).toMatchObject({ name: "Outside", cannot: true });
    expect((await editor(lead)).reviewerChange).toMatchObject({ name: "Member", cannot: false });
    expect((await viewer(member)).reviewerChange).toBeNull();
    expect((await editor(member)).reviewerChange).toBeNull();
  });

  it("lists the project's waiting work in its backlog, with those it can be changed on", async () => {
    const mine = await segmentation(member.id);
    const pooled = await pair("unsure", { reviewerPool: "federation_stewards", stewardRequired: true });
    await run("UPDATE workspace_standings SET standing = NULL WHERE user_id = ?", member.id);
    const page = await backlog(lead, projectId);
    expect(page.waiting.map((c: any) => c.task.id).sort()).toEqual([mine, pooled].sort());
    expect(Object.keys(page.reviewerChanges)).toEqual([mine]);
    expect(page.reviewerChanges[mine]).toMatchObject({ name: "Member", cannot: true });
    // What is listed is not counted again as other work on the board.
    expect(page.onBoard).toBe(0);
    // A member who only takes work is given none of it, and is told how much there is.
    expect(await backlog(doer, projectId)).toMatchObject({ waiting: [], reviewerChanges: {}, onBoard: 2 });
  });

  it("leaves out of the backlog a proposal the person may not open, its name and who proposed it", async () => {
    const entity = (await createTestEntity({ entityCode: "ne-prop01", displayName: "Proposed Name" })).id;
    const id = await inReview({ kind: "authorities.proposal", subjectType: "entity", subjectId: entity, assigneeId: outside.id, originUserId: outside.id, reviewerPool: "federation_stewards", stewardRequired: true });
    const citedId = (await createTestDescription({ repositoryId: await seedRepository(), referenceCode: "co-test-3" })).id;
    const proposal = { action: "change", recordType: "entity", recordId: entity, baseUpdatedAt: 1, changes: { displayName: "Proposed Name" }, cited: { descriptionId: citedId } };
    await run("INSERT INTO proposal_tasks (task_id, tenant_id, proposer_tenant_id, kind, record_type, record_id, payload, cited_description_id, created_at) VALUES (?, ?, ?, 'change', 'entity', ?, ?, ?, 1)", id, T, T, entity, JSON.stringify(proposal), citedId);
    const page = await backlog(lead, projectId);
    expect(page.waiting).toEqual([]);
    expect(page.onBoard).toBe(1);
    for (const secret of ["Proposed Name", outside.id, "Outside", id]) expect(JSON.stringify(page)).not.toContain(secret);
    // A steward opens it. The workspace is its federation's lead, so its admin is one.
    const own = await backlog(admin, projectId);
    expect(own.waiting.map((c: any) => [c.task.id, c.record.label])).toEqual([[id, "Proposed Name"]]);
    expect(own.onBoard).toBe(0);
    // The name of a record another federation has is given to nobody.
    await moveElsewhere(entity);
    expect(JSON.stringify(await backlog(admin, projectId))).not.toContain("Proposed Name");
  });

  it("lets the admin of an area, who belongs to no project, change it on the task's own page", async () => {
    const records = await person("Records", "cataloguer", { isRecordsAdmin: true });
    const authorities = await person("Authorities", "cataloguer", { isAuthoritiesAdmin: true });
    const cataloguing = await person("Cataloguing", "cataloguer", { isCollabAdmin: true });
    const submitted = async (id: string) => {
      await run("UPDATE tasks SET state = 'in_review', review_required = 1, assignee_id = ?, assigned_by = ?, assigned_at = 1, result = '{}' WHERE id = ?", doer.id, lead.id, id);
      return id;
    };
    const entity = await createTestEntity({ entityCode: "ne-own002", displayName: "Pedro Gove" });
    await run("UPDATE entities SET tenant_id = ? WHERE id = ?", T, entity.id);
    const named = [{ recordType: "entity", id: entity.id, referenceCode: "ne-own002", field: "display_name", currentValue: "Pedro Gove" }];
    const volumeId = await seedVolume({ projectId, status: "approved" });
    const promoted = await inReview({ kind: "cataloguing.promotion", subjectType: "volume", subjectId: volumeId });
    const byArea: Array<[User, string]> = [
      [records, await submitted(await query())],
      [records, await followUp()],
      [authorities, await submitted(await query(named))],
      [authorities, await pair("merge")],
      [authorities, await pair("unsure")],
    ];
    for (const [one, id] of byArea) {
      expect((await taskPage(one, id)).reviewerChange).toMatchObject({ taskId: id, name: null });
      expect(await change(one, id, settles.id)).toEqual({ status: 200, data: { ok: true } });
    }
    const promotion = await call(import("../../app/routes/_auth.admin.cataloguing.promote"), cataloguing, {}, undefined, `?task=${promoted}`);
    expect(promotion).toMatchObject({ status: 200, data: { task: { reviewerChange: { taskId: promoted } } } });
    expect(await change(cataloguing, promoted, records.id)).toEqual({ status: 200, data: { ok: true } });
  });

  it("reads no more for many reviewers named than for two", async () => {
    const named = async (n: number) => {
      for (let i = 0; i < n; i++) {
        const one = await person(`Reviewer ${i}`, "reviewer");
        await seedMember(projectId, one.id, "member");
        await segmentation(one.id);
      }
    };
    const reads = async () => {
      const counted = countingD1(env.DB);
      database = counted.db;
      const page = await backlog(lead, projectId);
      database = env.DB;
      expect(Object.values(page.reviewerChanges).every((c: any) => c.cannot === false)).toBe(true);
      return [page.waiting.length, counted.statements()];
    };
    await named(2);
    const [few, forFew] = await reads();
    await named(12);
    expect([few, ...(await reads())]).toEqual([2, 14, forFew]);
  });
});

describe("work with no reviewer named", () => {
  it("is in To review and in Home's count for a Reviewer outside the project who can approve it", async () => {
    const followed = await followUp();
    const asked = await query();
    await run("UPDATE tasks SET state = 'in_review', review_required = 1, assignee_id = ?, assigned_by = ?, assigned_at = 1, result = '{}' WHERE id = ?", doer.id, lead.id, asked);
    const merge = await pair("merge");
    const segmented = await segmentation();
    expect(await toReview(settles)).toEqual([expect.arrayContaining([followed, asked, merge]), 3]);
    // Without the authority to merge, or the record's area, only the query.
    expect(await toReview(outside)).toEqual([[asked], 1]);
    // A member of the project may still send a merge back.
    expect((await toReview(member))[0].sort()).toEqual([asked, merge, segmented].sort());
    expect(await toReview(doer)).toEqual([[], 0]);
  });
});

describe("a finished page check with no reviewer named", () => {
  it("is in To review and in Home's count for a Reviewer outside the project, who may approve it", async () => {
    has = { digitizationEnabled: true };
    const id = await pageCheck();
    expect(await toReview(outside)).toEqual([[id], 1]);
    expect(await toReview(doer)).toEqual([[], 0]);
    expect(await toReview(await person("Other", "cataloguer"))).toEqual([[], 0]);
  });
});

describe("a query on several records", () => {
  it("is shown as the stewards' to review when any of its records is shared", async () => {
    const own = (await createTestEntity({ entityCode: "ne-own001", displayName: "Pedro Gove" })).id;
    const shared = (await createTestEntity({ entityCode: "ne-shr001", displayName: "Pedro Gove" })).id;
    await run("UPDATE entities SET tenant_id = ? WHERE id = ?", T, own);
    const target = (id: string, referenceCode: string) => ({ recordType: "entity", id, referenceCode, field: "display_name", currentValue: "Pedro Gove" });
    const id = await query([target(own, "ne-own001"), target(shared, "ne-shr001")]);
    const alone = await query([target(own, "ne-own001")]);
    const cards = new Map((await backlog(lead, projectId)).backlog.map((c: any) => [c.task.id, c.reviewer]));
    expect(cards.get(id)).toBe("pool");
    expect(cards.get(alone)).toBeNull();
    expect((await taskPage(lead, id)).reviewedByStewards).toBe(true);
    expect((await taskPage(lead, alone)).reviewedByStewards).toBe(false);

    // Once another federation has the shared one, it is no record of the workspace: the card says what the page says.
    await moveElsewhere(shared);
    const card = (await backlog(lead, projectId)).backlog.find((c: any) => c.task.id === id);
    expect(card.reviewer).toBeNull();
    expect((await taskPage(lead, id)).reviewedByStewards).toBe(false);
  });
});

// @version v0.12.0
