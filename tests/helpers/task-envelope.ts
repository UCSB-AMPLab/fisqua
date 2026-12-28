/**
 * Test helper — a workspace for the task envelope's tests
 *
 * This module deals with the people, project and records the envelope's
 * suites share. `seedTaskWorld` creates, in the default test tenant with
 * the work system on, a project, a description and a volume
 * description, and one user for each part the tests play: a lead, two
 * cataloguers, a volunteer, two Reviewers, a federation steward and a
 * Reviewer who is a member workspace's admin but no steward; in the
 * second test tenant, a project and a description of its own. Each
 * person's standing is stored, and so are the lead's project membership,
 * the steward's federation membership and the member admin's flag, since
 * a move asks them again when it is written; their actors are built by
 * hand.
 *
 * `envCtx` builds the `EnvelopeContext` for an actor (or a program, with
 * null), over a registry of the fixture kinds, with tenant switches the
 * test may override. The read helpers return task records, events and
 * journal rows in the order they were written.
 *
 * `giveTask` files a segmentation or description task through the
 * envelope and gives it to a person, for the cataloguing screens'
 * suites.
 *
 * `seedTaskRow` writes one `tasks` row straight to the table, with
 * defaults that satisfy its checks (a fixture-note task on a
 * description, filed by a person, assigned when it has an assignee), so
 * a suite can test what reads a task without going through the
 * envelope's moves and what they write besides the row.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { drizzle } from "drizzle-orm/d1";
import { env } from "cloudflare:test";
import { asc, eq } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import type { Tenant } from "../../app/context";
import type { TaskActor } from "../../app/lib/tasks/contract";
import type { EnvelopeContext } from "../../app/lib/tasks/envelope.server";
import { buildRegistry, TASK_KINDS, type KindRegistry } from "../../app/lib/tasks/registry.server";
import { fileTask } from "../../app/lib/tasks/envelope.server";
import type { Standing } from "../../app/lib/validation/enums";
import { DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, SECOND_TEST_TENANT_ID } from "./db";
import { createTestUser } from "./auth";
import { createTestRepository } from "./repositories";
import { createTestDescription } from "./descriptions";
import { makeTenantContext } from "./context";
import { fixtureAfterKind, fixtureKind } from "./task-kinds";

export const db = () => drizzle(env.DB, { schema });

export interface TaskWorld {
  projectId: string;
  descId: string;
  descB: string;
  volDesc: string;
  otherProjectId: string;
  otherDescId: string;
  lead: TaskActor;
  cat: TaskActor;
  cat2: TaskActor;
  vol: TaskActor;
  rev: TaskActor;
  rev2: TaskActor;
  steward: TaskActor;
  memberAdminReviewer: TaskActor;
}

function actor(userId: string, over: Partial<TaskActor> = {}): TaskActor {
  return {
    userId,
    standing: "cataloguer",
    tenantId: DEFAULT_TEST_TENANT_ID,
    isWorkspaceAdmin: false,
    areaAdmin: new Set(),
    leadOf: new Set(),
    isSteward: false,
    ...over,
  };
}

export async function seedTaskWorld(): Promise<TaskWorld> {
  await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 1, volunteers_enabled = 1 WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID).run();
  const user = async (name: string, tenantId = DEFAULT_TEST_TENANT_ID) =>
    (await createTestUser({ email: `${name}-${crypto.randomUUID().slice(0, 8)}@example.test`, name, tenantId })).id;
  const ids = {
    lead: await user("lead"),
    cat: await user("cat"),
    cat2: await user("cat2"),
    vol: await user("vol"),
    rev: await user("rev"),
    rev2: await user("rev2"),
    steward: await user("steward", SECOND_TEST_TENANT_ID),
    memberAdminReviewer: await user("member-admin"),
  };
  for (const [name, id] of Object.entries(ids)) {
    const standing = name === "vol" ? "volunteer" : name === "lead" || name.startsWith("cat") ? "cataloguer" : "reviewer";
    await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, ?, 1)").bind(DEFAULT_TEST_TENANT_ID, id, standing).run();
  }
  // What makes the steward and the member admin what their actors say, as a move reads it again when it is written.
  await env.DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, ?, 'steward', 1)").bind(crypto.randomUUID(), ids.steward, DEFAULT_TEST_FEDERATION_ID).run();
  await env.DB.prepare("UPDATE users SET is_admin = 1 WHERE id = ?").bind(ids.memberAdminReviewer).run();
  const repo = await createTestRepository();
  const descId = (await createTestDescription({ repositoryId: repo.id, title: "Escritura", scopeContent: "Antes" })).id;
  const descB = (await createTestDescription({ repositoryId: repo.id, title: "Otra escritura", scopeContent: "Antes" })).id;
  const volDesc = (await createTestDescription({ repositoryId: repo.id, title: "Tomo 1" })).id;
  const projectId = crypto.randomUUID();
  const otherProjectId = crypto.randomUUID();
  const project = (id: string, tenantId: string, by: string) =>
    env.DB.prepare("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, 'Project', ?, 1, 1)").bind(id, tenantId, by).run();
  await project(projectId, DEFAULT_TEST_TENANT_ID, ids.lead);
  await env.DB.prepare("INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (?, ?, ?, 'lead', 1)").bind(crypto.randomUUID(), projectId, ids.lead).run();
  await project(otherProjectId, SECOND_TEST_TENANT_ID, ids.steward);
  const otherRepo = await createTestRepository({ tenantId: SECOND_TEST_TENANT_ID, code: "co-other" });
  const otherDescId = (await createTestDescription({ repositoryId: otherRepo.id, tenantId: SECOND_TEST_TENANT_ID })).id;
  return {
    projectId,
    descId,
    descB,
    volDesc,
    otherProjectId,
    otherDescId,
    lead: actor(ids.lead, { leadOf: new Set([projectId]) }),
    cat: actor(ids.cat),
    cat2: actor(ids.cat2),
    vol: actor(ids.vol, { standing: "volunteer" }),
    rev: actor(ids.rev, { standing: "reviewer" }),
    rev2: actor(ids.rev2, { standing: "reviewer" }),
    steward: actor(ids.steward, { standing: "reviewer", isSteward: true, leadOf: new Set([projectId]), tenantId: SECOND_TEST_TENANT_ID }),
    memberAdminReviewer: actor(ids.memberAdminReviewer, { standing: "reviewer", isWorkspaceAdmin: true }),
  };
}

export const fixtureKinds = (): KindRegistry => buildRegistry([fixtureKind(), fixtureAfterKind()]);

export function envCtx(
  a: TaskActor | null,
  over: { tenant?: Partial<Tenant>; kinds?: KindRegistry; now?: number } = {},
): EnvelopeContext {
  return {
    db: db(),
    tenant: makeTenantContext({ id: DEFAULT_TEST_TENANT_ID, workSystemEnabled: true, volunteersEnabled: true, ...over.tenant }),
    actor: a,
    now: over.now ?? Date.now(),
    kinds: over.kinds ?? fixtureKinds(),
  };
}

export const writeIdOf = async (taskId: string) =>
  (await db().select({ writeId: schema.tasks.writeId }).from(schema.tasks).where(eq(schema.tasks.id, taskId)).get())!.writeId;

export const recordsOf = (taskId: string) =>
  db()
    .select({ recordType: schema.taskRecords.recordType, recordId: schema.taskRecords.recordId, access: schema.taskRecords.access })
    .from(schema.taskRecords)
    .where(eq(schema.taskRecords.taskId, taskId))
    .all();

export const eventsOf = async (taskId: string) =>
  (
    await env.DB.prepare("SELECT rowid AS seq, * FROM task_events WHERE task_id = ? ORDER BY created_at, rowid").bind(taskId).all<Record<string, unknown>>()
  ).results.map((r) => ({
    event: r.event,
    actorUserId: r.actor_user_id,
    actorLabel: r.actor_label,
    namedUserId: r.named_user_id,
    fromState: r.from_state,
    toState: r.to_state,
    note: r.note,
    result: r.result,
  }));

export const journalForRecord = (recordId: string) =>
  db().select().from(schema.changelog).where(eq(schema.changelog.recordId, recordId)).orderBy(asc(schema.changelog.createdAt)).all();

export const description = async (id: string) =>
  (await db().select().from(schema.descriptions).where(eq(schema.descriptions.id, id)).get())!;

/**
 * Writes one task row directly and returns its id. `projectId` and
 * `originUserId` are required; an assignee with no `assignedBy` is
 * taken as assigned by the filer.
 */
export async function seedTaskRow(
  over: Partial<schema.TaskRow> & Pick<schema.TaskRow, "projectId" | "originUserId">,
): Promise<string> {
  const now = Date.now();
  const assigned = over.assigneeId != null;
  const row: schema.TaskRow = {
    id: crypto.randomUUID(),
    tenantId: DEFAULT_TEST_TENANT_ID,
    kind: "records.fixture-note",
    subjectType: "description",
    subjectId: crypto.randomUUID(),
    volumeDescriptionId: null,
    originKind: "person",
    originLabel: null,
    originRef: null,
    assigneeId: null,
    assignedBy: assigned ? over.originUserId : null,
    assignedAt: assigned ? now : null,
    reviewerId: null,
    reviewerPool: null,
    reviewRequired: null,
    reviewOutcome: null,
    stewardRequired: false,
    state: assigned ? "assigned" : "backlog",
    result: null,
    writeId: crypto.randomUUID(),
    createdAt: now,
    updatedAt: now,
    closedAt: null,
    ...over,
  };
  await db().insert(schema.tasks).values(row);
  return row.id;
}

/**
 * Files a task of a registered kind (segmentation, description) on
 * `subject` and gives it to `to`, as a program filing, so a suite of the
 * cataloguing screens can set up someone's work in one call. Returns the
 * task id.
 */
export async function giveTask(
  kind: "cataloguing.segmentation" | "cataloguing.description",
  projectId: string,
  subject: { type: "volume" | "entry"; id: string },
  to: { userId: string; standing?: Standing },
  opts: { reviewerId?: string } = {},
): Promise<string> {
  const out = await fileTask(envCtx(null, { kinds: TASK_KINDS }), {
    kind,
    projectId,
    subject,
    origin: { kind: "program", label: "test" },
    originUserId: to.userId,
    assignTo: { userId: to.userId, standing: to.standing ?? "cataloguer" },
    reviewerId: opts.reviewerId,
  });
  if (!out.ok) throw new Error(out.reason);
  return out.taskId;
}

export const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

// @version v0.12.0
