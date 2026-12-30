/**
 * Tests — who reaches record proposals through the pages
 *
 * This suite drives the routes of record proposals against workerd's D1,
 * with a federation that shares its authorities: the lead workspace (the
 * default test tenant), a member (AHR) and a second member (Komuni). It
 * pins that:
 *
 *   - a records-area worker cannot file a change from a record's page,
 *     and an authorities-only worker cannot file a new record from the
 *     description editor;
 *   - a person of the lead with no steward standing cannot open, approve,
 *     decline or send back a proposal, even one who works in the
 *     authorities area, so the cited description's text stays with the
 *     stewards;
 *   - a member workspace's person cannot open another workspace's
 *     proposal from their own host;
 *   - an authorities-only proposer corrects a change sent back to them on
 *     the record's own page, with the steward's note, and resends it,
 *     after which the page reloaded keeps no correction open;
 *   - the digest links a change's ruling to the record's page, and a new
 *     record's to the description editor.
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
import { runNotificationSweep } from "../../app/lib/notification-sweep.server";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { sentBackCorrection } from "../../app/components/authorities/correction-selection";

const leadTenant = () => makeTenantContext({ id: LEAD, name: "Neogranadina", workSystemEnabled: true, authoritiesEnabled: true });
const memberTenant = (id: string = AHR, slug = "ahr") => makeTenantContext({ id, slug, name: slug, federationId: FED, authoritiesEnabled: true, descriptiveStandard: "isadg" } as any);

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
const writeId = async (id: string) => (await env.DB.prepare("SELECT write_id AS w FROM tasks WHERE id = ?").bind(id).first<{ w: string }>())!.w;

describe("who reaches record proposals", () => {
  let citedId: string;
  let recordsWorker: User;
  let authoritiesWorker: User;
  let steward: User;
  let leadReviewer: User;
  let leadAuthorities: User;
  let komuniPerson: User;
  let entityId: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const now = Date.now();
    await env.DB.prepare("UPDATE federations SET shared_authorities_enabled = 1 WHERE id = ?").bind(FED).run();
    await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 1, authorities_enabled = 1 WHERE id = ?").bind(LEAD).run();
    for (const [id, slug] of [
      [AHR, "ahr"],
      ["t-komuni", "komuni"],
    ]) {
      await env.DB.prepare(
        "INSERT INTO tenants (id, slug, name, kind, descriptive_standard, status, crowdsourcing_enabled, vocabulary_hub_enabled, publish_pipeline_enabled, multi_repository_enabled, authorities_enabled, federation_id, created_at, updated_at) VALUES (?, ?, ?, 'tenant', 'isadg', 'active', 0, 1, 0, 0, 1, ?, ?, ?)",
      )
        .bind(id, slug, slug, FED, now, now)
        .run();
    }
    await seedRoleLists(FED, [{ list: "entity_role", code: "official", position: 1 }]);
    const repo = await createTestRepository({ tenantId: AHR, code: "co-ahr" });
    citedId = (await createTestDescription({ repositoryId: repo.id, tenantId: AHR, referenceCode: "co-ahr-con-caj001-car001-d7258", title: "Libro capitular del Cabildo de Rionegro, 1800" })).id;
    await env.DB.prepare("UPDATE descriptions SET scope_content = 'Secret scope text of the member' WHERE id = ?").bind(citedId).run();
    const person = async (name: string, tenantId: string, over: Partial<User> = {}) => {
      const id = (await createTestUser({ name, tenantId, isAdmin: !!over.isAdmin })).id;
      // Stored too, as the auth middleware and the batch of a write read it.
      return storeAccess(makeUserContext({ id, name, tenantId, ...over }));
    };
    recordsWorker = await person("records worker", AHR, { isRecordsAdmin: true, standing: "cataloguer" });
    authoritiesWorker = await person("authorities worker", AHR, { isAuthoritiesAdmin: true, standing: "cataloguer" });
    steward = await person("steward", LEAD, { isAdmin: true, standing: "reviewer" });
    leadReviewer = await person("lead reviewer", LEAD, { standing: "reviewer" });
    leadAuthorities = await person("lead authorities", LEAD, { isAuthoritiesAdmin: true, standing: "reviewer" });
    komuniPerson = await person("komuni", "t-komuni", { isAdmin: true, standing: "reviewer" });
    entityId = (await createTestEntity({ entityCode: "ne-ac0001", displayName: "Joseph Botero" })).id;
  });

  const proposeNew = async (u: User) => {
    const route = await import("../../app/routes/_auth.admin.descriptions.$id");
    const body = form({ _action: "propose_record", recordType: "person", name: "José María Botero", surname: "Botero", givenName: "José María", office: "alcalde", citedDescriptionId: citedId, citedNameAsWritten: "Joseph Maria Botero", citedRole: "official", note: "" });
    return route.action({ request: new Request(`http://ahr.fisqua.test/admin/descriptions/${citedId}`, { method: "POST", body }), context: await ctxFor(u), params: { id: citedId } } as any) as Promise<any>;
  };
  const entityPage = async (u: User) => (await import("../../app/routes/_auth.admin.entities.$id")) as any;
  const proposeChange = async (u: User) => {
    const route = await entityPage(u);
    const updatedAt = (await env.DB.prepare("SELECT updated_at AS u FROM entities WHERE id = ?").bind(entityId).first<{ u: number }>())!.u;
    const body = form({ _action: "propose_change", baseUpdatedAt: String(updatedAt), displayName: "José María Botero", citedReference: "co-ahr-con-caj001-car001-d7258", note: "" });
    return route.action({ request: new Request(`http://ahr.fisqua.test/admin/entities/${entityId}`, { method: "POST", body }), context: await ctxFor(u), params: { id: entityId } });
  };
  const taskId = async () => (await env.DB.prepare("SELECT task_id AS id FROM proposal_tasks").first<{ id: string }>())!.id;
  const leadPage = async (u: User, id: string) => {
    const route = await import("../../app/routes/_auth.tareas.$taskId");
    return route.loader({ request: new Request(`http://neogranadina.fisqua.test/tareas/${id}`), context: await ctxFor(u, leadTenant(), "neogranadina"), params: { taskId: id } } as any);
  };
  const leadAct = async (u: User, id: string, fields: Record<string, string>) => {
    const route = await import("../../app/routes/_auth.tareas.$taskId");
    return route.action({ request: new Request(`http://neogranadina.fisqua.test/tareas/${id}`, { method: "POST", body: form(fields) }), context: await ctxFor(u, leadTenant(), "neogranadina"), params: { taskId: id } } as any);
  };

  it("refuses a change from a records-area worker and a new record from an authorities-only worker", async () => {
    expect(await status(proposeChange(recordsWorker))).toBe(403);
    expect(await status(proposeNew(authoritiesWorker))).toBe(403);
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks").first()).toEqual({ n: 0 });
  });

  it("keeps the proposal and its cited description from a lead person who is no steward", async () => {
    await proposeNew(recordsWorker);
    const id = await taskId();
    for (const u of [leadReviewer, leadAuthorities]) {
      expect(await status(leadPage(u, id))).toBe(404);
      for (const intent of ["approve", "decline", "send_back"]) {
        expect(await status(leadAct(u, id, { intent, writeId: await writeId(id), note: "x" }))).toBe(404);
      }
    }
    expect(await env.DB.prepare("SELECT state FROM tasks WHERE id = ?").bind(id).first()).toEqual({ state: "in_review" });
    const data = (await leadPage(steward, id)) as any;
    expect(data.cited.scopeContent).toBe("Secret scope text of the member");
  });

  it("does not open another workspace's proposal from a member's own host", async () => {
    await proposeNew(recordsWorker);
    const id = await taskId();
    const route = await import("../../app/routes/_auth.tareas.$taskId");
    expect(await status(route.loader({ request: new Request(`http://komuni.fisqua.test/tareas/${id}`), context: await ctxFor(komuniPerson, memberTenant("t-komuni", "komuni"), "komuni"), params: { taskId: id } } as any))).toBe(404);
    expect(await status(route.loader({ request: new Request(`http://ahr.fisqua.test/tareas/${id}`), context: await ctxFor(recordsWorker), params: { taskId: id } } as any))).toBe(404);
  });

  it("lets an authorities-only proposer correct a sent-back change on the record's page, and links the digest there", async () => {
    expect(await proposeChange(authoritiesWorker)).toEqual({ ok: true, message: "proposal_filed" });
    const id = await taskId();
    expect(await leadAct(steward, id, { intent: "send_back", writeId: await writeId(id), note: "Cite the will" }).then((r: any) => r.json())).toEqual({ ok: true });
    const route = await entityPage(authoritiesWorker);
    const data = await route.loader({ request: new Request(`http://ahr.fisqua.test/admin/entities/${entityId}`), context: await ctxFor(authoritiesWorker), params: { id: entityId } });
    expect(data.changeProposals).toMatchObject([{ taskId: id, state: "sent_back", note: "Cite the will", mine: true }]);
    const updatedAt = (await env.DB.prepare("SELECT updated_at AS u FROM entities WHERE id = ?").bind(entityId).first<{ u: number }>())!.u;
    // The correction cites the stored description without asking for it again.
    expect(data.changeProposals[0].cited).toMatchObject({ id: citedId });
    const body = form({ _action: "resubmit_change", taskId: id, writeId: await writeId(id), baseUpdatedAt: String(updatedAt), displayName: "José María Botero y Vélez", citedDescriptionId: data.changeProposals[0].cited.id, note: "" });
    expect(await route.action({ request: new Request(`http://ahr.fisqua.test/admin/entities/${entityId}`, { method: "POST", body }), context: await ctxFor(authoritiesWorker), params: { id: entityId } })).toEqual({ ok: true, message: "proposal_resent" });
    expect(await env.DB.prepare("SELECT state FROM tasks WHERE id = ?").bind(id).first()).toEqual({ state: "in_review" });
    // The page reloaded after the resubmission keeps no correction open over the task in review.
    expect(sentBackCorrection(data.changeProposals, id)).toMatchObject({ taskId: id });
    const after = await route.loader({ request: new Request(`http://ahr.fisqua.test/admin/entities/${entityId}`), context: await ctxFor(authoritiesWorker), params: { id: entityId } });
    expect(after.changeProposals).toMatchObject([{ taskId: id, state: "in_review" }]);
    expect(sentBackCorrection(after.changeProposals, id)).toBeNull();

    const sent: Array<{ to: string; html: string }> = [];
    await env.DB.prepare("UPDATE users SET locale = 'en' WHERE id = ?").bind(authoritiesWorker.id).run();
    await runNotificationSweep((await import("drizzle-orm/d1")).drizzle(env.DB), {
      now: Date.now() + 10 * 86_400_000,
      hostSuffix: ".fisqua.test",
      appConfig: { appName: "Fisqua", senderEmail: "noreply@example.test" },
      sendEmail: async (to, _s, html) => {
        sent.push({ to, html });
      },
      kinds: TASK_KINDS,
    });
    const email = (await env.DB.prepare("SELECT email FROM users WHERE id = ?").bind(authoritiesWorker.id).first<{ email: string }>())!.email;
    expect(sent.find((m) => m.to === email)!.html).toContain(`href="https://ahr.fisqua.test/admin/entities/${entityId}"`);
  });

  it("opens a lead-workspace proposer's own proposal page", async () => {
    const leadProposer = await storeAccess(makeUserContext({ id: (await createTestUser({ name: "lead proposer", tenantId: LEAD })).id, name: "lead proposer", tenantId: LEAD, isRecordsAdmin: true, standing: "cataloguer" }));
    const leadRepo = await createTestRepository({ code: "co-lead" });
    const leadDesc = (await createTestDescription({ repositoryId: leadRepo.id, referenceCode: "co-lead-1" })).id;
    const route = await import("../../app/routes/_auth.admin.descriptions.$id");
    const body = form({ _action: "propose_record", recordType: "person", name: "Ana Botero", surname: "Botero", givenName: "Ana", office: "priora", citedDescriptionId: leadDesc, citedNameAsWritten: "Ana Botero", citedRole: "official", note: "" });
    expect(await route.action({ request: new Request(`http://neogranadina.fisqua.test/admin/descriptions/${leadDesc}`, { method: "POST", body }), context: await ctxFor(leadProposer, leadTenant(), "neogranadina"), params: { id: leadDesc } } as any)).toEqual({ ok: true, message: "proposal_filed" });
    const data = (await leadPage(leadProposer, await taskId())) as any;
    expect(data).toMatchObject({ page: "proposal", may: { review: false } });
  });

  it("lets a steward by federation membership open and approve a proposal", async () => {
    await proposeNew(recordsWorker);
    const id = await taskId();
    const member = makeUserContext({ id: (await createTestUser({ name: "membership steward", tenantId: "t-komuni" })).id, name: "membership steward", tenantId: "t-komuni", standing: "reviewer" });
    await env.DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, ?, 'steward', 1)").bind(crypto.randomUUID(), member.id, FED).run();
    await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, 'reviewer', 1)").bind(LEAD, member.id).run();
    const data = (await leadPage(member, id)) as any;
    expect(data).toMatchObject({ page: "proposal", may: { review: true, approve: true } });
    expect(await leadAct(member, id, { intent: "approve", writeId: await writeId(id) }).then((r: any) => r.json())).toEqual({ ok: true });
  });
});

// @version v0.12.0
