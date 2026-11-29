/**
 * Test helper — a workspace for the task envelope's tests
 *
 * This module deals with the people, project and records the envelope's
 * suites share. `seedTaskWorld` creates, in the default test tenant with
 * the work system on, a project, a description and a volume
 * description, and one user for each part the tests play: a lead, two
 * cataloguers, a volunteer, two Reviewers, a federation steward and a
 * Reviewer who is a member workspace's admin but no steward; in the
 * second test tenant, a project and a description of its own. Actors
 * are built by hand, since the person loader with standings comes
 * later.
 *
 * `envCtx` builds the `EnvelopeContext` for an actor (or a program, with
 * null), over a registry of the fixture kinds, with tenant switches the
 * test may override. The read helpers return task records, events and
 * journal rows in the order they were written.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { drizzle } from "drizzle-orm/d1";
import { env } from "cloudflare:test";
import { asc, eq } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import type { Tenant } from "../../app/context";
import type { TaskActor } from "../../app/lib/tasks/contract";
import type { EnvelopeContext } from "../../app/lib/tasks/envelope.server";
import { buildRegistry, type KindRegistry } from "../../app/lib/tasks/registry.server";
import { DEFAULT_TEST_TENANT_ID, SECOND_TEST_TENANT_ID } from "./db";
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
  const repo = await createTestRepository();
  const descId = (await createTestDescription({ repositoryId: repo.id, title: "Escritura", scopeContent: "Antes" })).id;
  const descB = (await createTestDescription({ repositoryId: repo.id, title: "Otra escritura", scopeContent: "Antes" })).id;
  const volDesc = (await createTestDescription({ repositoryId: repo.id, title: "Tomo 1" })).id;
  const projectId = crypto.randomUUID();
  const otherProjectId = crypto.randomUUID();
  const project = (id: string, tenantId: string, by: string) =>
    env.DB.prepare("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, 'Project', ?, 1, 1)").bind(id, tenantId, by).run();
  await project(projectId, DEFAULT_TEST_TENANT_ID, ids.lead);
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

export const count = async (table: string) => (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

// @version v0.10.0
