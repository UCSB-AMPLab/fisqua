/**
 * Tests — tasks that notices are about
 *
 * This module writes the rows of a heading's task, or a possible
 * duplicate's, straight into the tables, for the suites that test how
 * notices are swept and only need something for a notice to name, and of
 * a possible duplicate already answered, for those that test what the
 * list leaves out. The tasks sit in one project of the workspace, made
 * on the first call.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { env } from "cloudflare:test";
import { DEFAULT_TEST_TENANT_ID } from "./db";

const PROGRAM = "f15c0a00-0000-4000-8000-000000000001";

async function projectOf(tenantId: string): Promise<string> {
  const id = `waiting-${tenantId.slice(0, 8)}`;
  await env.DB.prepare(
    "INSERT OR IGNORE INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, 'Waiting tasks', (SELECT id FROM users ORDER BY id = ? DESC, id LIMIT 1), 1, 1)",
  )
    .bind(id, tenantId, PROGRAM)
    .run();
  // Tasks are opened, and told of, only where the work system and authorities are on.
  await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 1, authorities_enabled = 1 WHERE id = ?").bind(tenantId).run();
  return id;
}

/** Whoever holds a task is a member of its project, so the workspace's pages admit them. */
async function join(projectId: string, userId: string): Promise<void> {
  await env.DB.prepare("INSERT OR IGNORE INTO project_members (id, project_id, user_id, role, created_at) VALUES (?, ?, ?, 'member', 1)")
    .bind(`member-${projectId}-${userId}`, projectId, userId)
    .run();
}

async function seedTask(id: string, kind: string, subjectType: string, subjectId: string, tenantId: string, assigneeId: string | null): Promise<void> {
  const projectId = await projectOf(tenantId);
  if (assigneeId) await join(projectId, assigneeId);
  await env.DB.prepare(
    "INSERT INTO tasks (id, tenant_id, project_id, kind, subject_type, subject_id, origin_kind, origin_label, assignee_id, assigned_by, assigned_at, state, write_id, created_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, 'program', 'test-fixture', ?, ?, ?, ?, ?, 1, 1)",
  )
    .bind(id, tenantId, projectId, kind, subjectType, subjectId, assigneeId, assigneeId, assigneeId ? 1 : null, assigneeId ? "assigned" : "backlog", `write-${id}`)
    .run();
}

/** An open task on a heading of the subject index, held by `assigneeId` when one is given. */
export async function seedHeadingTask(o: { id: string; name: string; tenantId?: string; assigneeId?: string | null }): Promise<void> {
  const tenantId = o.tenantId ?? DEFAULT_TEST_TENANT_ID;
  await seedTask(o.id, "authorities.heading", "heading", o.id, tenantId, o.assigneeId ?? null);
  await env.DB.prepare("INSERT INTO heading_tasks (task_id, tenant_id, heading, proposed_type, proposed_name, created_at) VALUES (?, ?, ?, 'person', ?, 1)")
    .bind(o.id, tenantId, o.name, o.name)
    .run();
}

/** An open task on two entity records that may be the same. */
export async function seedPairTask(o: { id: string; pair: [string, string]; tenantId?: string; assigneeId?: string | null }): Promise<void> {
  await seedTask(o.id, "authorities.duplicate-pair", "entity-pair", [...o.pair].sort().join("|"), o.tenantId ?? DEFAULT_TEST_TENANT_ID, o.assigneeId ?? null);
}

/** A closed task that answered a pair of records of the workspace. */
export async function seedAnsweredPair(o: {
  id: string;
  pair: [string, string];
  result: { answer: "apart" | "unsure"; note: string } | { answer: "merge"; survivorId: string; note: string };
  by: string;
  tenantId?: string;
  recordType?: "entity" | "place";
}): Promise<void> {
  const tenantId = o.tenantId ?? DEFAULT_TEST_TENANT_ID;
  await env.DB.prepare(
    "INSERT INTO tasks (id, tenant_id, project_id, kind, subject_type, subject_id, origin_kind, origin_label, assignee_id, assigned_by, assigned_at, review_required, state, result, write_id, created_at, updated_at, closed_at) " +
      "VALUES (?, ?, ?, 'authorities.duplicate-pair', ?, ?, 'program', 'test-fixture', ?, ?, 1, 0, 'done', ?, ?, 1, 1, 1)",
  )
    .bind(o.id, tenantId, await projectOf(tenantId), `${o.recordType ?? "entity"}-pair`, [...o.pair].sort().join("|"), o.by, o.by, JSON.stringify(o.result), `write-${o.id}`)
    .run();
}

// @version v0.12.0
