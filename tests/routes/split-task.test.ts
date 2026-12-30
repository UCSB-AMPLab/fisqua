/**
 * Tests — the split task on the split page
 *
 * This suite drives the entity split page with a task
 * (`/admin/entities/:id/split?task=`) against workerd's D1. It pins that:
 *
 *   - a split task's page is the split page with the task: `/tareas/:id`
 *     sends the person there;
 *   - the holder, a volunteer included, opens it and submits the split
 *     for review in place of splitting; another volunteer gets a 404;
 *   - the reviewer opens it read-only with the doer's choices, and
 *     approving applies them;
 *   - a submission whose lists of links do not parse as lists of ids, or
 *     name links the record does not have in the workspace, is refused
 *     before review; the page without a task refuses a malformed list;
 *   - without a task the page stays closed to a volunteer, and with
 *     someone else's task it stays closed to a Cataloguer.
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
import { createTestDescription } from "../helpers/descriptions";
import { createTestRepository } from "../helpers/repositories";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedMember } from "../helpers/project-volumes";
import { grantContext, tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { ensureStandingProject } from "../../app/lib/projects.server";
import { fileTask } from "../../app/lib/tasks/envelope.server";
import { loadTaskActor } from "../../app/lib/tasks/actor.server";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";

const tenant = () => makeTenantContext({ id: T, name: "Neogranadina", workSystemEnabled: true, volunteersEnabled: true, authoritiesEnabled: true });

async function ctxFor(user: User) {
  const c: any = new RouterContextProvider();
  c.set(userContext, user);
  c.set(tenantContext, tenant());
  c.set(grantContext, null);
  c.cloudflare = { env };
  await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: c, params: {} } as any, async () => new Response(null));
  return c;
}

async function caught(p: Promise<unknown>): Promise<any> {
  try {
    return await p;
  } catch (e) {
    if (e instanceof Response) return e;
    throw e;
  }
}

async function load(user: User, id: string, search = "") {
  const route = await import("../../app/routes/_auth.admin.entities.$id.split");
  return caught(route.loader({ request: new Request(`http://neogranadina.fisqua.test/admin/entities/${id}/split${search}`), context: await ctxFor(user), params: { id } } as any));
}

async function post(user: User, id: string, fields: Record<string, string>) {
  const route = await import("../../app/routes/_auth.admin.entities.$id.split");
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.append(k, v);
  return caught(route.action({ request: new Request(`http://neogranadina.fisqua.test/admin/entities/${id}/split?task=x`, { method: "POST", body }), context: await ctxFor(user), params: { id } } as any));
}

const writeId = async (id: string) => (await env.DB.prepare("SELECT write_id AS w FROM tasks WHERE id = ?").bind(id).first<{ w: string }>())!.w;
const stateOf = async (id: string) => (await env.DB.prepare("SELECT state FROM tasks WHERE id = ?").bind(id).first<{ state: string }>())!.state;

describe("the split task on the split page", () => {
  let admin: User, vol: User, vol2: User;
  let a: string, taskId: string, version: number;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    await env.DB.prepare("UPDATE tenants SET entity_code_prefix = 'ne', volunteers_enabled = 1 WHERE id = ?").bind(T).run();
    const person = async (name: string, over: Partial<User> = {}) => storeAccess(makeUserContext({ id: (await createTestUser({ name })).id, name, ...over }));
    admin = await person("admin", { isAuthoritiesAdmin: true, standing: "cataloguer" });
    vol = await person("vol", { standing: "volunteer" });
    vol2 = await person("vol2", { standing: "volunteer" });
    a = (await createTestEntity({ entityCode: "ne-st0001", displayName: "Diego Holguín" })).id;
    await env.DB.prepare("UPDATE entities SET tenant_id = ? WHERE id = ?").bind(T, a).run();
    version = (await env.DB.prepare("SELECT updated_at AS v FROM entities WHERE id = ?").bind(a).first<{ v: number }>())!.v;
    const db = drizzle(env.DB);
    const project = await ensureStandingProject(db, tenant(), admin.id);
    await seedMember(project.id, vol.id, "member", "volunteer");
    const actor = await loadTaskActor(db, tenant(), admin);
    const out = await fileTask({ db, tenant: tenant() as any, actor, now: Date.now(), kinds: TASK_KINDS }, {
      kind: "authorities.split",
      projectId: project.id,
      subject: { type: "entity", id: a },
      origin: { kind: "person" },
      assignTo: { userId: vol.id, standing: "volunteer" },
    });
    if (!out.ok) throw new Error(JSON.stringify(out));
    taskId = out.taskId;
  });

  const form = () => ({
    nameA: "Diego Holguín (1580)",
    nameB: "Diego Holguín (1620)",
    reason: "Two men of one name",
    choices: JSON.stringify({ datesOfExistence: "original", history: "both", wikidataId: "original", viafId: "new", dbeId: "original" }),
    linkIds: "[]",
    _updatedAt: String(version),
  });

  it("sends the task's page to the split page with the task", async () => {
    const route = await import("../../app/routes/_auth.tareas.$taskId");
    const res = await caught(route.loader({ request: new Request(`http://neogranadina.fisqua.test/tareas/${taskId}`), context: await ctxFor(vol), params: { taskId } } as any));
    expect(res).toBeInstanceOf(Response);
    expect(res.headers.get("Location")).toBe(`/admin/entities/${a}/split?task=${taskId}`);
  });

  it("lets the holder submit the split for review, and the reviewer approve it read-only", async () => {
    const page = await load(vol, a, `?task=${taskId}`);
    expect(page.task).toMatchObject({ id: taskId, may: { answer: true, review: false } });
    expect((await load(vol2, a, `?task=${taskId}`)).status).toBe(404);
    const sent = await post(vol, a, { ...form(), _action: "task_submit", taskId, writeId: await writeId(taskId) });
    expect(sent).toMatchObject({ ok: true });
    expect(await stateOf(taskId)).toBe("in_review");
    const review = await load(admin, a, `?task=${taskId}`);
    expect(review.task).toMatchObject({ may: { answer: false, review: true } });
    expect(review.task.result).toMatchObject({ nameB: "Diego Holguín (1620)" });
    expect(await post(admin, a, { _action: "task_approve", taskId, writeId: await writeId(taskId) })).toMatchObject({ ok: true });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM entities WHERE display_name = 'Diego Holguín (1620)'").first<{ n: number }>())!.n).toBe(1);
  });

  it("refuses a submission whose lists of links are malformed or name links the record does not have, before review", async () => {
    const otherRecord = (await createTestEntity({ entityCode: "ne-st0002", displayName: "Otro" })).id;
    // A real link, of another record.
    const d = await createTestDescription({ tenantId: T, repositoryId: (await createTestRepository()).id });
    const otherLink = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO description_entities (id, description_id, entity_id, role, sequence, attributes, created_at) VALUES (?, ?, ?, 'creator', 0, '{}', 1)")
      .bind(otherLink, d.id, otherRecord)
      .run();
    for (const [field, value] of [
      ["linkIds", "not json"],
      ["linkIds", '{"a":1}'],
      ["linkIds", "[1, 2]"],
      ["entryLinkIds", '[""]'],
      ["linkIds", JSON.stringify([crypto.randomUUID()])],
      ["linkIds", JSON.stringify([otherLink])],
      ["entryLinkIds", JSON.stringify([crypto.randomUUID()])],
    ] as const) {
      const sent = await post(vol, a, { ...form(), [field]: value, _action: "task_submit", taskId, writeId: await writeId(taskId) });
      expect(sent, `${field}=${value}`).toMatchObject({ ok: false, taskRefusal: "invalid_result" });
      expect(await stateOf(taskId)).not.toBe("in_review");
    }
    // Without a task, the page refuses a malformed list too, splitting nothing.
    const direct = await post(admin, a, { ...form(), linkIds: "not json" });
    expect(direct).toMatchObject({ ok: false });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM entities WHERE display_name = 'Diego Holguín (1620)'").first<{ n: number }>())!.n).toBe(0);
  });

  it("stays closed to a Cataloguer with someone else's task", async () => {
    const other = makeUserContext({ id: (await createTestUser({ name: "other" })).id, standing: "cataloguer" });
    expect((await load(other, a, `?task=${taskId}`)).status).toBe(404);
  });

  it("stays closed to a volunteer without a task", async () => {
    expect((await load(vol, a)).status).toBe(403);
  });
});

// @version v0.12.0
