/**
 * Tests — tasks withdrawn when their record is merged or deleted
 *
 * This suite pins that a record merged away or deleted takes its open
 * possible-duplicate, split and query tasks with it, withdrawn by the
 * program in the same batch with the note "Record merged" or "Record
 * deleted", by every path:
 *
 *   - the duplicates list's merge and the pair page's merge;
 *   - the merge workbench;
 *   - a possible-duplicate task's approved merge (the task itself is done,
 *     not withdrawn);
 *   - the merge statements the command line renders
 *     (`composeMergeStatements`);
 *   - the entity page's delete;
 *
 * and that a query on one of the loser's description links (covered as
 * `entity-link`) goes with the merge that moves or drops the link,
 * and that a task whose subject cannot be read (a record merged since it
 * was filed) is withdrawn by hand like any other. A task on the survivor alone is kept.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser, storeAccess } from "../helpers/auth";
import { createTestEntity } from "../helpers/entities";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { mergePair } from "../helpers/pair-merge";
import { evidenceFields, evidenceFor } from "../helpers/merge-evidence";
import { grantContext, tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { pairKey } from "../../app/lib/authority-duplicates.server";
import { ensureStandingProject } from "../../app/lib/projects.server";
import { approveTask, assignTask, fileTask, submitTask, withdrawTask } from "../../app/lib/tasks/envelope.server";
import { loadTaskActor } from "../../app/lib/tasks/actor.server";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { composeMergeStatements, parseVariants } from "../../app/lib/pair-merge.server";
import { authorityScope } from "../../app/lib/authority-ownership.server";
import { entities } from "../../app/db/schema";
import type { TaskActor } from "../../app/lib/tasks/contract";

const tenant = (work = true) => makeTenantContext({ id: T, name: "Neogranadina", workSystemEnabled: work, volunteersEnabled: true, authoritiesEnabled: true });
const db = () => drizzle(env.DB);

async function ctxFor(user: User, work = true) {
  const c: any = new RouterContextProvider();
  c.set(userContext, user);
  c.set(tenantContext, tenant(work));
  c.set(grantContext, null);
  c.cloudflare = { env };
  await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: c, params: {} } as any, async () => new Response(null));
  return c;
}

const post = (url: string, fields: Array<[string, string]>) => {
  const body = new FormData();
  for (const [k, v] of fields) body.append(k, v);
  return new Request(`http://neogranadina.fisqua.test${url}`, { method: "POST", body });
};

const tasksBy = async () =>
  Object.fromEntries((await env.DB.prepare("SELECT kind, subject_id, state FROM tasks").all<{ kind: string; subject_id: string; state: string }>()).results.map((r) => [`${r.kind} ${r.subject_id}`, r.state]));
const withdrawalNote = async (subjectId: string) =>
  (await env.DB.prepare("SELECT e.note FROM task_events e JOIN tasks t ON t.id = e.task_id WHERE t.subject_id = ? AND e.event = 'withdrawn'").bind(subjectId).first<{ note: string }>())?.note ?? null;

describe("tasks withdrawn with their record", () => {
  let admin: User, actor: TaskActor, projectId: string;
  let a: string, b: string, c: string;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    admin = await storeAccess(makeUserContext({ id: (await createTestUser({ name: "admin" })).id, isAuthoritiesAdmin: true, standing: "reviewer" }));
    a = (await createTestEntity({ entityCode: "ne-wd0001", displayName: "Diego Holguín" })).id;
    b = (await createTestEntity({ entityCode: "ne-wd0002", displayName: "Diego Holguín" })).id;
    c = (await createTestEntity({ entityCode: "ne-wd0003", displayName: "Diego Olguín" })).id;
    await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id IN (?, ?, ?)").bind(T, a, b, c).run();
    actor = await loadTaskActor(db(), tenant(), admin);
    projectId = (await ensureStandingProject(db(), tenant(), admin.id)).id;
    // Open tasks on the loser (b): a split, and a pair with a third record; one on the survivor (a) alone.
    for (const subject of [
      { kind: "authorities.split", type: "entity", id: b },
      { kind: "authorities.duplicate-pair", type: "entity-pair", id: pairKey(b, c) },
      { kind: "authorities.split", type: "entity", id: a },
    ]) {
      const out = await fileTask({ db: db(), tenant: tenant() as any, actor, now: Date.now(), kinds: TASK_KINDS }, { kind: subject.kind, projectId, subject: { type: subject.type, id: subject.id }, origin: { kind: "person" } });
      if (!out.ok) throw new Error(JSON.stringify(out));
    }
  });

  const expectLoserTasksWithdrawn = async (note = "Record merged") => {
    const t = await tasksBy();
    expect(t[`authorities.split ${b}`]).toBe("withdrawn");
    expect(t[`authorities.duplicate-pair ${pairKey(b, c)}`]).toBe("withdrawn");
    expect(t[`authorities.split ${a}`]).toBe("backlog");
    expect(await withdrawalNote(b)).toBe(note);
  };

  it("withdraws a query on a link of the record merged away", async () => {
    const evidence = await evidenceFor(b, a);
    const link = (await env.DB.prepare("SELECT id FROM description_entities WHERE entity_id = ?").bind(b).first<{ id: string }>())!.id;
    const query = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO tasks (id, tenant_id, project_id, kind, subject_type, subject_id, origin_kind, origin_user_id, state, write_id, created_at, updated_at) VALUES (?, ?, ?, 'authorities.name-form', 'entity-link', ?, 'person', ?, 'backlog', ?, 1, 1)",
    )
      .bind(query, T, projectId, link, admin.id, crypto.randomUUID())
      .run();
    await env.DB.prepare("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, 'entity-link', ?, 'work')").bind(query, link).run();
    await mergePair(db(), admin, tenant() as any, "entity", a, b, "same", Date.now(), undefined, evidence);
    await expectLoserTasksWithdrawn();
    expect((await env.DB.prepare("SELECT state FROM tasks WHERE id = ?").bind(query).first<{ state: string }>())!.state).toBe("withdrawn");
  });

  it("by the merge workbench", async () => {
    const { action } = await import("../../app/routes/_auth.admin.entities.$id.merge");
    const evidence = await evidenceFor(b, a);
    const version = (await env.DB.prepare("SELECT updated_at AS v FROM entities WHERE id = ?").bind(b).first<{ v: number }>())!.v;
    const res = await action({
      request: post(`/admin/entities/${b}/merge`, [["_action", "merge"], ["reason", "same"], ["survivorId", a], ["linkIds", "[]"], ["addVariants", "true"], ["_updatedAt", String(version)], ...evidenceFields(evidence)]),
      context: await ctxFor(admin),
      params: { id: b },
    } as any);
    expect((res as Response).status).toBe(302);
    await expectLoserTasksWithdrawn();
  });

  it("by a possible-duplicate task's approved merge, which is itself done", async () => {
    const c_ = { db: db(), tenant: tenant() as any, now: Date.now(), kinds: TASK_KINDS };
    const filed = await fileTask({ ...c_, actor }, { kind: "authorities.duplicate-pair", projectId, subject: { type: "entity-pair", id: pairKey(a, b) }, origin: { kind: "person" } });
    if (!filed.ok) throw new Error(JSON.stringify(filed));
    const cat = await storeAccess<TaskActor>({ ...actor, userId: (await createTestUser({ name: "cat" })).id, standing: "cataloguer", areaAdmin: new Set(), isWorkspaceAdmin: false });
    const wid = async () => (await env.DB.prepare("SELECT write_id AS w FROM tasks WHERE id = ?").bind(filed.taskId).first<{ w: string }>())!.w;
    await assignTask({ ...c_, actor }, { taskId: filed.taskId, to: cat, expectedWriteId: await wid() });
    await submitTask({ ...c_, actor: cat }, { taskId: filed.taskId, result: { answer: "merge", survivorId: a, evidence: await evidenceFor(b, a), note: "" }, expectedWriteId: await wid() });
    expect(await approveTask({ ...c_, actor }, { taskId: filed.taskId, expectedWriteId: await wid() })).toEqual({ ok: true });
    expect((await tasksBy())[`authorities.duplicate-pair ${pairKey(a, b)}`]).toBe("done");
    await expectLoserTasksWithdrawn();
  });

  it("by the merge statements the command line renders", async () => {
    const read = async (id: string) => (await db().select().from(entities).where(authorityScope(entities, tenant().federationId, T)).all()).find((r) => r.id === id)!;
    const [s, l] = [await read(a), await read(b)];
    const snap = (r: typeof s) => ({ id: r.id, displayName: r.displayName, code: r.entityCode, nameVariants: r.nameVariants, mergedInto: r.mergedInto, sources: r.sources, updatedAt: r.updatedAt });
    const { statements } = composeMergeStatements(db(), {
      recordType: "entity",
      scope: undefined,
      federationId: tenant().federationId,
      survivor: snap(s),
      loser: snap(l),
      linkPlan: { statements: [], droppedLinks: [], movedLinks: 0, repointed: [] },
      userId: admin.id,
      reason: null,
      now: Date.now(),
    });
    await db().batch(statements as any);
    expect(parseVariants((await read(a)).nameVariants)).toContain("Diego Holguín");
    await expectLoserTasksWithdrawn();
  });

  it("by the entity page's delete", async () => {
    const { action } = await import("../../app/routes/_auth.admin.entities.$id");
    await action({ request: post(`/admin/entities/${b}`, [["_action", "delete"]]), context: await ctxFor(admin), params: { id: b } } as any);
    expect(await env.DB.prepare("SELECT id FROM entities WHERE id = ?").bind(b).first()).toBeNull();
    await expectLoserTasksWithdrawn("Record deleted");
  });

  it("lets a task be withdrawn by hand when its record cannot be read", async () => {
    await env.DB.prepare("UPDATE entities SET merged_into = ? WHERE id = ?").bind(a, c).run();
    const id = (await env.DB.prepare("SELECT id FROM tasks WHERE subject_id = ?").bind(pairKey(b, c)).first<{ id: string }>())!.id;
    const wid = (await env.DB.prepare("SELECT write_id AS w FROM tasks WHERE id = ?").bind(id).first<{ w: string }>())!.w;
    expect(await withdrawTask({ db: db(), tenant: tenant() as any, actor, now: Date.now(), kinds: TASK_KINDS }, { taskId: id, note: "Merged elsewhere", expectedWriteId: wid })).toEqual({ ok: true });
  });
});

// @version v0.12.0
