/**
 * Tests — record proposals as tasks
 *
 * This suite drives `authorities.proposal`
 * (`app/lib/tasks/kinds/proposal.server.ts`) and its filing across
 * workspaces (`app/lib/tasks/member-proposal.server.ts`) against
 * workerd's D1, with a federation that shares its authorities: the lead
 * workspace (the default test tenant) and a member (AHR). It pins that:
 *
 *   - a member's proposal is filed in the lead's standing project,
 *     already in review with the stewards, the proposer as its doer and
 *     origin; the standing project is made by the program's user, and the
 *     proposer leads nothing there;
 *   - nobody else files into the lead this way: no standing, a workspace
 *     with authorities off, a description of another workspace, an
 *     incomplete record are refused (who works in which area is pinned
 *     in `kind-proposal-filing.test.ts`);
 *   - only a steward applies a proposal on shared records: a Reviewer of
 *     the lead who is no steward is refused;
 *   - approving a new record creates it shared, with the proposer as
 *     `created_by`, links the cited description, and writes the `create`
 *     row with the task and the steward as reviewer, all in one batch;
 *   - a change proposal changes the shared record and journals it with
 *     the task; when the record has moved since it was proposed, the
 *     approval is refused `record_changed` and the task stays in review;
 *   - declining writes no record and closes the task, and needs a note;
 *   - "edit before approving" applies the steward's version;
 *   - a record of the same name made meanwhile is refused `record_exists`
 *     unless the steward confirms;
 *   - a proposal sent back is resubmitted by its proposer from their own
 *     workspace and goes back to the stewards.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { seedRoleLists } from "../helpers/vocabulary";
import { envCtx, writeIdOf, seedTaskRow } from "../helpers/task-envelope";
import { AHR_TENANT_ID } from "../../app/lib/tenant";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { approveTask, readTask, sendBackTask } from "../../app/lib/tasks/envelope.server";
import { fileMemberProposal, resubmitMemberProposal } from "../../app/lib/tasks/member-proposal.server";
import { PROPOSAL_KIND } from "../../app/lib/tasks/kinds/proposal.server";
import { PROGRAM_USER_ID } from "../../app/lib/program-user";
import type { TaskActor } from "../../app/lib/tasks/contract";
import type { Tenant } from "../../app/context";

const db = () => drizzle(env.DB, { schema });
const count = async (q: string, ...binds: unknown[]) => (await env.DB.prepare(q).bind(...binds).first<{ n: number }>())!.n;

function actor(userId: string, tenantId: string, over: Partial<TaskActor> = {}): TaskActor {
  return { userId, standing: "cataloguer", tenantId, isWorkspaceAdmin: false, areaAdmin: new Set(), leadOf: new Set(), isSteward: false, ...over };
}

describe("record proposals", () => {
  let member: Tenant;
  let citedId: string;
  let leadDescId: string;
  let proposer: TaskActor;
  let volunteer: TaskActor;
  let steward: TaskActor;
  let leadReviewer: TaskActor;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const now = Date.now();
    await env.DB.prepare("UPDATE federations SET shared_authorities_enabled = 1 WHERE id = ?").bind(DEFAULT_TEST_FEDERATION_ID).run();
    await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 1, authorities_enabled = 1 WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID).run();
    await env.DB.prepare(
      "INSERT INTO tenants (id, slug, name, kind, descriptive_standard, status, crowdsourcing_enabled, vocabulary_hub_enabled, publish_pipeline_enabled, multi_repository_enabled, authorities_enabled, volunteers_enabled, federation_id, created_at, updated_at) VALUES (?, 'ahr', 'Archivo Histórico de Rionegro', 'tenant', 'isadg', 'active', 1, 1, 0, 0, 1, 1, ?, ?, ?)",
    )
      .bind(AHR_TENANT_ID, DEFAULT_TEST_FEDERATION_ID, now, now)
      .run();
    member = (await db().select().from(schema.tenants).where(eq(schema.tenants.id, AHR_TENANT_ID)).get())!;
    await seedRoleLists(DEFAULT_TEST_FEDERATION_ID, [
      { list: "entity_role", code: "official", position: 1 },
      { list: "place_role", code: "created", position: 1 },
    ]);
    const repo = await createTestRepository({ tenantId: AHR_TENANT_ID, code: "co-ahr" });
    citedId = (await createTestDescription({ repositoryId: repo.id, tenantId: AHR_TENANT_ID, referenceCode: "co-ahr-con-caj001-car001-d7258", title: "Libro capitular del Cabildo de Rionegro, 1800" })).id;
    await env.DB.prepare("UPDATE descriptions SET date_start = '1800', date_end = '1800' WHERE id = ?").bind(citedId).run();
    const leadRepo = await createTestRepository();
    leadDescId = (await createTestDescription({ repositoryId: leadRepo.id })).id;
    const user = async (name: string, tenantId: string, isAdmin = false) => (await createTestUser({ name, tenantId, isAdmin })).id;
    proposer = actor(await user("proposer", AHR_TENANT_ID), AHR_TENANT_ID);
    // The proposer's standing in their own workspace, which the resend's batch asks again.
    await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, 'cataloguer', 1)").bind(AHR_TENANT_ID, proposer.userId).run();
    // The areas they work in, where a new record and a change are proposed, on their row.
    await env.DB.prepare("UPDATE users SET is_records_admin = 1, is_authorities_admin = 1 WHERE id = ?").bind(proposer.userId).run();
    volunteer = actor(await user("volunteer", AHR_TENANT_ID), AHR_TENANT_ID, { standing: "volunteer" });
    steward = actor(await user("steward", DEFAULT_TEST_TENANT_ID, true), DEFAULT_TEST_TENANT_ID, { standing: "reviewer", isSteward: true, isWorkspaceAdmin: true });
    leadReviewer = actor(await user("lead-reviewer", DEFAULT_TEST_TENANT_ID), DEFAULT_TEST_TENANT_ID, { standing: "reviewer" });
    // The others' standings, which a move's batch asks again.
    for (const a of [volunteer, steward, leadReviewer]) {
      await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, ?, 1)").bind(a.tenantId, a.userId, a.standing).run();
    }
  });

  const memberCtx = (a: TaskActor | null, tenant: Tenant = member) => ({ db: db(), tenant, actor: a, areas: { records: true, authorities: true }, now: Date.now() });
  const leadCtx = (a: TaskActor) => envCtx(a, { kinds: TASK_KINDS, tenant: { authoritiesEnabled: true } });
  const newPerson = (over: Record<string, unknown> = {}) => ({
    action: "new",
    record: { type: "person", name: "José María Botero", surname: "Botero", givenName: "José María", office: "alcalde ordinario", cited: { descriptionId: citedId, nameAsWritten: "Joseph Maria Botero", role: "official" }, ...over },
  });
  const file = async (by: TaskActor = proposer, proposal: unknown = newPerson(), note = "He signs as alcalde in 1800.") => fileMemberProposal(memberCtx(by), { proposal, note });
  const filed = async (...args: Parameters<typeof file>) => {
    const out = await file(...args);
    if (!out.ok) throw new Error(JSON.stringify(out));
    return out.taskId;
  };
  const task = (id: string) => readTask(db(), DEFAULT_TEST_TENANT_ID, id);
  const approve = async (taskId: string, by: TaskActor, editedResult?: unknown, note?: string) =>
    approveTask(leadCtx(by), { taskId, editedResult, note, expectedWriteId: await writeIdOf(taskId) });

  it("files a member's proposal in the lead's standing project, in review with the stewards", async () => {
    const taskId = await filed();
    const t = await task(taskId);
    expect(t).toMatchObject({
      kind: PROPOSAL_KIND,
      tenantId: DEFAULT_TEST_TENANT_ID,
      state: "in_review",
      reviewRequired: true,
      reviewerPool: "federation_stewards",
      stewardRequired: true,
      originKind: "member_proposal",
      originUserId: proposer.userId,
      assigneeId: proposer.userId,
      subjectType: "proposal",
      subjectId: taskId,
    });
    const project = await db().select().from(schema.projects).where(eq(schema.projects.id, t!.projectId)).get();
    expect(project).toMatchObject({ tenantId: DEFAULT_TEST_TENANT_ID, createdBy: PROGRAM_USER_ID });
    expect(JSON.parse(project!.settings!)).toEqual({ standing: "authorities" });
    expect(await count("SELECT COUNT(*) AS n FROM project_members WHERE project_id = ?", t!.projectId)).toBe(0);
    expect(await db().select().from(schema.proposalTasks).where(eq(schema.proposalTasks.taskId, taskId)).get()).toMatchObject({
      tenantId: DEFAULT_TEST_TENANT_ID,
      proposerTenantId: AHR_TENANT_ID,
      kind: "new",
      recordType: "entity",
      recordId: null,
      citedDescriptionId: citedId,
    });
    expect(await count("SELECT COUNT(*) AS n FROM entities")).toBe(0);
  });

  it("refuses filing by anyone else: no standing, authorities off, another workspace's description, an incomplete record", async () => {
    expect(await file({ ...proposer, noStanding: true })).toMatchObject({ ok: false, reason: "not_allowed" });
    const off = { ...member, authoritiesEnabled: false };
    expect(await fileMemberProposal(memberCtx(proposer, off), { proposal: newPerson(), note: "" })).toMatchObject({ ok: false, reason: "kind_unavailable" });
    const foreign = newPerson({ cited: { descriptionId: leadDescId, nameAsWritten: "x", role: "official" } });
    expect(await file(proposer, foreign)).toMatchObject({ ok: false, reason: "subject_not_found" });
    expect(await file(proposer, newPerson({ office: "" }))).toMatchObject({ ok: false, reason: "invalid_result" });
    expect(await count("SELECT COUNT(*) AS n FROM tasks")).toBe(0);
  });

  it("keeps the approval to a steward, and creates the record, its link and its create row in one batch", async () => {
    const taskId = await filed();
    expect(await approve(taskId, leadReviewer)).toMatchObject({ ok: false, reason: "steward_required" });
    expect(await approve(taskId, steward)).toEqual({ ok: true });
    expect(await task(taskId)).toMatchObject({ state: "done", reviewOutcome: "approved", reviewerId: steward.userId });
    const e = await db().select().from(schema.entities).get();
    expect(e).toMatchObject({ tenantId: null, displayName: "José María Botero", sortName: "Botero, José María", surname: "Botero", givenName: "José María", entityType: "person", createdBy: proposer.userId, datesOfExistence: "fl. 1800" });
    const link = await db().select().from(schema.descriptionEntities).where(eq(schema.descriptionEntities.entityId, e!.id)).get();
    expect(link).toMatchObject({ descriptionId: citedId, role: "official", nameAsRecorded: "Joseph Maria Botero" });
    expect(await count("SELECT COUNT(*) AS n FROM changelog WHERE record_id = ? AND kind = 'create' AND task_id = ? AND user_id = ? AND reviewed_by = ?", e!.id, taskId, proposer.userId, steward.userId)).toBe(1);
    expect((await db().select().from(schema.proposalTasks).where(eq(schema.proposalTasks.taskId, taskId)).get())!.recordId).toBe(e!.id);
  });

  it("applies a change to a shared record, and refuses it record_changed when the record has moved since", async () => {
    const e = await createTestEntity({ entityCode: "ne-pr0001", displayName: "Joseph Botero" });
    const row = (await db().select().from(schema.entities).where(eq(schema.entities.id, e.id)).get())!;
    const change = { action: "change", recordType: "entity", recordId: e.id, baseUpdatedAt: row.updatedAt, changes: { displayName: "José María Botero", nameVariants: ["Joseph Botero"] }, cited: { descriptionId: citedId } };
    const taskId = await filed(proposer, change);
    expect(await task(taskId)).toMatchObject({ subjectType: "entity", subjectId: e.id, state: "in_review" });
    expect(await approve(taskId, steward)).toEqual({ ok: true });
    const after = (await db().select().from(schema.entities).where(eq(schema.entities.id, e.id)).get())!;
    expect(after).toMatchObject({ displayName: "José María Botero", nameVariants: JSON.stringify(["Joseph Botero"]), updatedBy: proposer.userId });
    expect(await count("SELECT COUNT(*) AS n FROM changelog WHERE record_id = ? AND kind = 'update' AND task_id = ? AND reviewed_by = ?", e.id, taskId, steward.userId)).toBe(1);

    const second = await filed(proposer, { ...change, baseUpdatedAt: after.updatedAt, changes: { history: "Alcalde ordinario de Rionegro." } });
    await env.DB.prepare("UPDATE entities SET updated_at = updated_at + 5 WHERE id = ?").bind(e.id).run();
    expect(await approve(second, steward)).toMatchObject({ ok: false, reason: "record_changed" });
    expect(await task(second)).toMatchObject({ state: "in_review" });
    expect((await db().select().from(schema.entities).where(eq(schema.entities.id, e.id)).get())!.history).toBeNull();
  });

  it("declines with a note and writes nothing", async () => {
    const taskId = await filed();
    expect(await approve(taskId, steward, { decision: "decline", note: "" }, "")).toMatchObject({ ok: false });
    expect(await approve(taskId, steward, { decision: "decline", note: "Already recorded as ne-xxxx" }, "Already recorded as ne-xxxx")).toEqual({ ok: true });
    expect(await task(taskId)).toMatchObject({ state: "done" });
    expect(await count("SELECT COUNT(*) AS n FROM entities")).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM changelog")).toBe(0);
  });

  it("applies the steward's edited version", async () => {
    const taskId = await filed();
    const edited = newPerson({ name: "José María Botero y Vélez", sortName: "Botero y Vélez, José María" });
    expect(await approve(taskId, steward, edited, "The full name is in the 1801 book.")).toEqual({ ok: true });
    expect(await task(taskId)).toMatchObject({ state: "done", reviewOutcome: "edited" });
    expect(await db().select().from(schema.entities).get()).toMatchObject({ displayName: "José María Botero y Vélez", sortName: "Botero y Vélez, José María", createdBy: proposer.userId });
  });

  it("refuses record_exists when a record of the name was made meanwhile, unless the steward confirms", async () => {
    const taskId = await filed();
    await createTestEntity({ entityCode: "ne-pr0002", displayName: "José María Botero" });
    expect(await approve(taskId, steward)).toMatchObject({ ok: false, reason: "record_exists" });
    expect(await approve(taskId, steward, { ...newPerson(), confirmNew: true }, "Another man of the same name.")).toEqual({ ok: true });
    expect(await count("SELECT COUNT(*) AS n FROM entities")).toBe(2);
  });

  it("goes back to the stewards when the proposer resubmits a proposal sent back to them", async () => {
    const taskId = await filed();
    expect(await sendBackTask(leadCtx(steward), { taskId, note: "Which office?", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    expect(await task(taskId)).toMatchObject({ state: "sent_back" });
    expect(await resubmitMemberProposal(memberCtx(volunteer), { taskId, proposal: newPerson(), note: "", expectedWriteId: await writeIdOf(taskId) })).toMatchObject({ ok: false, reason: "not_allowed" });
    // The records area taken away between the check and the batch: refused.
    const leaveArea = async () => void (await env.DB.prepare("UPDATE users SET is_records_admin = 0 WHERE id = ?").bind(proposer.userId).run());
    expect(await resubmitMemberProposal({ ...memberCtx(proposer), afterRead: leaveArea } as any, { taskId, proposal: newPerson({ office: "alcalde de primer voto" }), note: "Alcalde de primer voto.", expectedWriteId: await writeIdOf(taskId) })).toMatchObject({ ok: false, reason: "access_changed" });
    await env.DB.prepare("UPDATE users SET is_records_admin = 1 WHERE id = ?").bind(proposer.userId).run();
    expect(await resubmitMemberProposal(memberCtx(proposer), { taskId, proposal: newPerson({ office: "alcalde de primer voto" }), note: "Alcalde de primer voto.", expectedWriteId: await writeIdOf(taskId) })).toEqual({ ok: true });
    const t = await task(taskId);
    expect(t).toMatchObject({ state: "in_review", reviewerPool: "federation_stewards", reviewOutcome: null });
    expect(JSON.parse(t!.result!).record.office).toBe("alcalde de primer voto");
  });
});

// @version v0.12.0
