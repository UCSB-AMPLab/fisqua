/**
 * Tests — record proposals from the pages people work on
 *
 * This suite drives the routes that file and review record proposals
 * against workerd's D1, with a federation that shares its authorities:
 * the lead workspace (the default test tenant) and a member (AHR). It
 * pins that:
 *
 *   - the description editor's "Propose a new record…" files a proposal
 *     citing the description being edited, and refuses an incomplete one
 *     with the missing fields by name; the description then shows the
 *     proposed name as waiting for review;
 *   - the picker's search answers a person with a standing who does not
 *     work in the authorities area, so the editor can offer to propose,
 *     and still refuses someone with no standing;
 *   - a shared record's page offers "Propose a change" to someone who is
 *     no steward, and files the change;
 *   - the steward's page reads the proposal with the member's cited
 *     description and similar existing records, is closed to a lead
 *     cataloguer with no part in it, and runs decline (note required),
 *     send back and approve.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID as FED, DEFAULT_TEST_TENANT_ID as LEAD } from "../helpers/db";
import { createTestUser, storeAccess } from "../helpers/auth";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { createTestEntity } from "../helpers/entities";
import { seedRoleLists } from "../helpers/vocabulary";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { grantContext, tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { AHR_TENANT_ID as AHR } from "../../app/lib/tenant";

const leadTenant = () => makeTenantContext({ id: LEAD, name: "Neogranadina", workSystemEnabled: true, authoritiesEnabled: true });
const memberTenant = () => makeTenantContext({ id: AHR, slug: "ahr", name: "Archivo Histórico de Rionegro", federationId: FED, authoritiesEnabled: true, descriptiveStandard: "isadg" } as any);

async function ctxFor(user: User, tenant = memberTenant(), host = "ahr") {
  const c: any = new RouterContextProvider();
  c.set(userContext, user);
  c.set(tenantContext, tenant);
  c.set(grantContext, null);
  c.cloudflare = { env };
  await i18nextMiddleware({ request: new Request(`http://${host}.fisqua.test/?lang=en`), context: c, params: {} } as any, async () => new Response(null));
  return c;
}

async function status(p: Promise<unknown>): Promise<number> {
  try {
    const r = await p;
    return r instanceof Response ? r.status : 200;
  } catch (e) {
    if (e instanceof Response) return e.status;
    throw e;
  }
}

const form = (fields: Record<string, string>) => {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) f.append(k, v);
  return f;
};

describe("record proposals from the pages", () => {
  let citedId: string;
  let memberAdmin: User;
  let noStanding: User;
  let steward: User;
  let leadCat: User;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const now = Date.now();
    await env.DB.prepare("UPDATE federations SET shared_authorities_enabled = 1 WHERE id = ?").bind(FED).run();
    await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 1, authorities_enabled = 1 WHERE id = ?").bind(LEAD).run();
    await env.DB.prepare(
      "INSERT INTO tenants (id, slug, name, kind, descriptive_standard, status, crowdsourcing_enabled, vocabulary_hub_enabled, publish_pipeline_enabled, multi_repository_enabled, authorities_enabled, federation_id, created_at, updated_at) VALUES (?, 'ahr', 'Archivo Histórico de Rionegro', 'tenant', 'isadg', 'active', 0, 1, 0, 0, 1, ?, ?, ?)",
    )
      .bind(AHR, FED, now, now)
      .run();
    await seedRoleLists(FED, [{ list: "entity_role", code: "official", position: 1 }]);
    const repo = await createTestRepository({ tenantId: AHR, code: "co-ahr" });
    citedId = (await createTestDescription({ repositoryId: repo.id, tenantId: AHR, referenceCode: "co-ahr-con-caj001-car001-d7258", title: "Libro capitular del Cabildo de Rionegro, 1800" })).id;
    const person = async (name: string, tenantId: string, over: Partial<User> = {}) => {
      const id = (await createTestUser({ name, tenantId, isAdmin: !!over.isAdmin })).id;
      // Stored too, as the auth middleware and the batch of a write read it.
      return storeAccess(makeUserContext({ id, name, tenantId, ...over }));
    };
    memberAdmin = await person("member records admin", AHR, { isRecordsAdmin: true, standing: "cataloguer" });
    noStanding = await person("no standing", AHR, { isRecordsAdmin: true, standing: null });
    steward = await person("steward", LEAD, { isAdmin: true, standing: "reviewer" });
    leadCat = await person("lead cataloguer", LEAD, { standing: "cataloguer" });
  });

  const propose = async (fields: Record<string, string>) => {
    const route = await import("../../app/routes/_auth.admin.descriptions.$id");
    const body = form({ _action: "propose_record", recordType: "person", name: "José María Botero", surname: "Botero", givenName: "José María", office: "alcalde", citedDescriptionId: citedId, citedNameAsWritten: "Joseph Maria Botero", citedRole: "official", note: "", ...fields });
    return (await route.action({ request: new Request(`http://ahr.fisqua.test/admin/descriptions/${citedId}`, { method: "POST", body }), context: await ctxFor(memberAdmin), params: { id: citedId } } as any)) as any;
  };
  const taskIdOf = async () => (await env.DB.prepare("SELECT task_id AS id FROM proposal_tasks").first<{ id: string }>())!.id;

  it("files a proposal from the editor, refuses an incomplete one by field, and shows the name as waiting", async () => {
    const refused = await propose({ office: "" });
    expect(refused.ok).toBe(false);
    expect(Object.keys(refused.errors)).toEqual(["record.office"]);
    expect(await propose({})).toEqual({ ok: true, message: "proposal_filed" });
    expect(await env.DB.prepare("SELECT tenant_id, proposer_tenant_id, cited_description_id FROM proposal_tasks").first()).toEqual({ tenant_id: LEAD, proposer_tenant_id: AHR, cited_description_id: citedId });
    const route = await import("../../app/routes/_auth.admin.descriptions.$id");
    const data = (await route.loader({ request: new Request(`http://ahr.fisqua.test/admin/descriptions/${citedId}`), context: await ctxFor(memberAdmin), params: { id: citedId } } as any)) as any;
    expect(data.proposals.mayPropose).toBe(true);
    expect(data.proposals.list).toMatchObject([{ kind: "new", recordType: "entity", name: "José María Botero", state: "in_review", mine: true }]);
  });

  it("answers the picker's search for someone who works in the records area, and not for a cataloguer outside it", async () => {
    await createTestEntity({ entityCode: "ne-pp0001", displayName: "Joseph Botero" });
    const route = await import("../../app/routes/_auth.admin.entities");
    const search = async (u: User) => route.loader({ request: new Request("http://ahr.fisqua.test/admin/entities?_search=true&q=Botero"), context: await ctxFor(u), params: {} } as any);
    const res = (await search(memberAdmin)) as Response;
    expect(((await res.json()) as Array<{ displayName: string }>).map((r) => r.displayName)).toEqual(["Joseph Botero"]);
    const cataloguer = makeUserContext({ id: (await createTestUser({ name: "member cataloguer", tenantId: AHR })).id, tenantId: AHR, standing: "cataloguer" });
    expect(await status(search(cataloguer))).toBe(403);
  });

  it("resends a sent-back proposal from the description, corrected", async () => {
    await propose({});
    const taskId = await taskIdOf();
    const writeId = (await env.DB.prepare("SELECT write_id AS w FROM tasks WHERE id = ?").bind(taskId).first<{ w: string }>())!.w;
    const { sendBackTask } = await import("../../app/lib/tasks/envelope.server");
    const { envCtx } = await import("../helpers/task-envelope");
    const { TASK_KINDS } = await import("../../app/lib/tasks/registry.server");
    const stewardActor = { userId: steward.id, standing: "reviewer" as const, tenantId: LEAD, isWorkspaceAdmin: true, areaAdmin: new Set<any>(), leadOf: new Set<string>(), isSteward: true };
    expect(await sendBackTask(envCtx(stewardActor, { kinds: TASK_KINDS, tenant: { authoritiesEnabled: true } }), { taskId, note: "Which office?", expectedWriteId: writeId })).toEqual({ ok: true });
    const route = await import("../../app/routes/_auth.admin.descriptions.$id");
    const data = (await route.loader({ request: new Request(`http://ahr.fisqua.test/admin/descriptions/${citedId}`), context: await ctxFor(memberAdmin), params: { id: citedId } } as any)) as any;
    expect(data.proposals.list).toMatchObject([{ taskId, state: "sent_back", note: "Which office?", mine: true }]);
    const shown = (await env.DB.prepare("SELECT write_id AS w FROM tasks WHERE id = ?").bind(taskId).first<{ w: string }>())!.w;
    expect(await propose({ _action: "resubmit_proposal", taskId, writeId: shown, office: "alcalde de primer voto" })).toEqual({ ok: true, message: "proposal_resent" });
    expect(await env.DB.prepare("SELECT state FROM tasks WHERE id = ?").bind(taskId).first()).toEqual({ state: "in_review" });
  });

  it("files a change to a shared record from its page", async () => {
    const e = await createTestEntity({ entityCode: "ne-pp0002", displayName: "Joseph Botero" });
    const authoritiesMember = await storeAccess({ ...memberAdmin, isAuthoritiesAdmin: true });
    const route = await import("../../app/routes/_auth.admin.entities.$id");
    const updatedAt = (await env.DB.prepare("SELECT updated_at AS u FROM entities WHERE id = ?").bind(e.id).first<{ u: number }>())!.u;
    const body = form({ _action: "propose_change", baseUpdatedAt: String(updatedAt), displayName: "José María Botero", citedReference: "co-ahr-con-caj001-car001-d7258", note: "Spelled in full in 1800." });
    const out = (await route.action({ request: new Request(`http://ahr.fisqua.test/admin/entities/${e.id}`, { method: "POST", body }), context: await ctxFor(authoritiesMember), params: { id: e.id } } as any)) as any;
    expect(out).toEqual({ ok: true, message: "proposal_filed" });
    const row = await env.DB.prepare("SELECT kind, record_id, payload FROM proposal_tasks").first<{ kind: string; record_id: string; payload: string }>();
    expect(row).toMatchObject({ kind: "change", record_id: e.id });
    expect(JSON.parse(row!.payload).changes).toEqual({ displayName: "José María Botero" });
  });

  describe("the steward's page", () => {
    const page = async (u: User, taskId: string) => {
      const route = await import("../../app/routes/_auth.tareas.$taskId");
      return route.loader({ request: new Request(`http://neogranadina.fisqua.test/tareas/${taskId}`), context: await ctxFor(u, leadTenant(), "neogranadina"), params: { taskId } } as any) as Promise<any>;
    };
    const act = async (u: User, taskId: string, fields: Record<string, string>) => {
      const route = await import("../../app/routes/_auth.tareas.$taskId");
      const res = (await route.action({ request: new Request(`http://neogranadina.fisqua.test/tareas/${taskId}`, { method: "POST", body: form(fields) }), context: await ctxFor(u, leadTenant(), "neogranadina"), params: { taskId } } as any)) as Response;
      return { status: res.status, body: (await res.json()) as any };
    };
    const writeId = async (id: string) => (await env.DB.prepare("SELECT write_id AS w FROM tasks WHERE id = ?").bind(id).first<{ w: string }>())!.w;

    it("reads the proposal with the member's cited description and similar records, closed to a lead cataloguer", async () => {
      await createTestEntity({ entityCode: "ne-pp0003", displayName: "José María Botero Vélez" });
      await propose({});
      const taskId = await taskIdOf();
      const data = await page(steward, taskId);
      expect(data).toMatchObject({ page: "proposal", kind: "new", fromWorkspace: "Archivo Histórico de Rionegro", cited: { id: citedId, referenceCode: "co-ahr-con-caj001-car001-d7258" }, may: { review: true, approve: true } });
      expect(data.similar.map((r: { name: string }) => r.name)).toEqual(["José María Botero Vélez"]);
      expect(await status(page(leadCat, taskId))).toBe(404);
    });

    it("refuses an edit whose result is not JSON, and leaves the task in review", async () => {
      await propose({});
      const taskId = await taskIdOf();
      const out = await act(steward, taskId, { intent: "edit", writeId: await writeId(taskId), result: "{not json", note: "Edited." });
      expect(out).toMatchObject({ status: 400, body: { ok: false, reason: "invalid_result" } });
      expect(await env.DB.prepare("SELECT state FROM tasks WHERE id = ?").bind(taskId).first()).toEqual({ state: "in_review" });
      expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM entities").first()).toEqual({ n: 0 });
    });

    it("declines with a note only, sends back, and approves", async () => {
      await propose({});
      const first = await taskIdOf();
      expect((await act(steward, first, { intent: "decline", writeId: await writeId(first), note: "" })).status).toBe(400);
      expect((await act(steward, first, { intent: "send_back", writeId: await writeId(first), note: "Which office?" })).body).toEqual({ ok: true });
      await env.DB.prepare("DELETE FROM notification_outbox").run();
      await propose({ name: "Pedro Botero", surname: "Botero", givenName: "Pedro" });
      const second = (await env.DB.prepare("SELECT task_id AS id FROM proposal_tasks WHERE task_id <> ?").bind(first).first<{ id: string }>())!.id;
      expect((await act(steward, second, { intent: "decline", writeId: await writeId(second), note: "Recorded already" })).body).toEqual({ ok: true });
      await propose({ name: "Juan Botero", surname: "Botero", givenName: "Juan" });
      const third = (await env.DB.prepare("SELECT task_id AS id FROM proposal_tasks WHERE task_id NOT IN (?, ?)").bind(first, second).first<{ id: string }>())!.id;
      expect((await act(steward, third, { intent: "approve", writeId: await writeId(third) })).body).toEqual({ ok: true });
      expect(await env.DB.prepare("SELECT display_name AS n, tenant_id AS t FROM entities").all()).toMatchObject({ results: [{ n: "Juan Botero", t: null }] });
    });
  });
});

// @version v0.12.0
