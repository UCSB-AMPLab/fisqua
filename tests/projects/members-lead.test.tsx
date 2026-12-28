/**
 * Tests — a project's members page: Lead is the only role
 *
 * A project gives one role, Lead; every other member holds the standing
 * the workspace gives them. This suite drives the members page's
 * loader, action and markup, and pins that:
 *
 *   - the add-member picker lists only people of this workspace with a
 *     standing who are not members, with the note and a link to the
 *     Team page;
 *   - adding a person without a standing is refused, whatever the form
 *     says;
 *   - Make lead turns a member into a lead and records it in the access
 *     history; Remove as lead turns them back;
 *   - each member shows their standing read-only, and the Lead pill only
 *     for leads;
 *   - in Spanish, Make lead takes the member's form;
 *   - a grant-holder member with no stored standing shows Cataloguer, the
 *     federation's default.
 *
 * Every value here is a test value: no real tenant or person.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { createRoutesStub, RouterContextProvider } from "react-router";
import resources from "../../app/locales";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedMember, seedProject } from "../helpers/project-volumes";
import { grantContext, impersonationContext, tenantContext, userContext, type User } from "../../app/context";
import MembersPage, { action, loader } from "../../app/routes/_auth.projects.$id.members";

type Db = ReturnType<typeof drizzle>;
const T0 = 1_800_000_000_000;

async function context(user: User) {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ workSystemEnabled: true }));
  ctx.set(grantContext, null);
  ctx.set(impersonationContext, null);
  (ctx as any).cloudflare = { env };
  const { i18nextMiddleware } = await import("../../app/middleware/i18next");
  await (i18nextMiddleware as any)({ request: new Request("http://localhost/?lang=en"), params: {}, context: ctx }, async () => new Response(null));
  return ctx;
}

async function render(loaderData: unknown, lang: "en" | "es" = "en"): Promise<string> {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: lang, fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
  const path = "/projects/p/members";
  const Stub = createRoutesStub([
    { path, Component: () => React.createElement(MembersPage as React.ComponentType<any>, { loaderData, params: { id: "p" }, matches: [] }) },
  ]);
  return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: [path] })));
}

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

async function seedUser(db: Db, name: string, flags: Partial<typeof schema.users.$inferInsert> = {}): Promise<User> {
  const id = crypto.randomUUID();
  const email = `${name.toLowerCase().replace(/\s+/g, "-")}-${id.slice(0, 6)}@example.test`;
  await db.insert(schema.users).values({ id, tenantId: T, email, name, createdAt: T0, updatedAt: T0, ...flags });
  return makeUserContext({ id, tenantId: T, email, name });
}
const setStanding = (userId: string, standing: string | null) =>
  env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, ?, 1)").bind(T, userId, standing).run();
const roleOf = async (projectId: string, userId: string) =>
  (await env.DB.prepare("SELECT role FROM project_members WHERE project_id = ? AND user_id = ?").bind(projectId, userId).first<{ role: string }>())?.role;

describe("a project's members page", () => {
  let db: Db;
  let lead: User;
  let ana: User;
  let pedro: User;
  let jairo: User;
  let project: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    db = drizzle(env.DB);
    lead = await seedUser(db, "Lucía Lead");
    ana = await seedUser(db, "Ana Ortiz", { pronouns: "she" });
    pedro = await seedUser(db, "Pedro Paz");
    jairo = await seedUser(db, "Jairo Melo", { isArchiveUser: true });
    project = await seedProject(lead.id);
    await seedMember(project, lead.id, "lead", "cataloguer");
    await setStanding(ana.id, "reviewer");
    await setStanding(pedro.id, "cataloguer");
  });

  const load = async () => loader({ request: new Request("http://localhost/"), params: { id: project }, context: await context(lead) } as any) as Promise<any>;
  const post = async (fields: Record<string, string>) => {
    const request = new Request("http://localhost/?lang=en", { method: "POST", body: new URLSearchParams(fields) });
    try {
      const result = await action({ request, params: { id: project }, context: await context(lead) } as any);
      return result instanceof Response ? result.status : result;
    } catch (e) {
      if (e instanceof Response) return e.status;
      throw e;
    }
  };

  it("the picker lists only people with a standing, with the note and the Team link", async () => {
    const data = await load();
    const optionIds = data.availableUsers.map((u: { id: string }) => u.id);
    expect(optionIds.sort()).toEqual([ana.id, pedro.id].sort());
    expect(optionIds).not.toContain(jairo.id);
    const html = await render(data);
    expect(html).toContain('href="/admin/cataloguing/team"');
    expect(text(html)).toContain("Only people with a standing can be added.");
    expect(text(html)).toContain("Ana Ortiz (she/her)");
  });

  it("addMember refuses a person without a standing", async () => {
    expect(await post({ _action: "addMember", userId: jairo.id })).toBe(400);
    expect(await roleOf(project, jairo.id)).toBeUndefined();
    expect(await post({ _action: "addMember", userId: pedro.id })).toMatchObject({ ok: true });
    expect(await roleOf(project, pedro.id)).toBe("member");
    expect(await post({ _action: "addMember", userId: ana.id, asLead: "1" })).toMatchObject({ ok: true });
    expect(await roleOf(project, ana.id)).toBe("lead");
  });

  it("Make lead turns a member into lead and records it; Remove as lead turns them back", async () => {
    await seedMember(project, pedro.id, "member");
    const membershipId = (await env.DB.prepare("SELECT id FROM project_members WHERE user_id = ?").bind(pedro.id).first<{ id: string }>())!.id;
    expect(await post({ _action: "setLead", membershipId, lead: "1", shown_role: "member" })).toMatchObject({ ok: true });
    expect(await roleOf(project, pedro.id)).toBe("lead");
    expect(await post({ _action: "setLead", membershipId, lead: "0", shown_role: "lead" })).toMatchObject({ ok: true });
    expect(await roleOf(project, pedro.id)).toBe("member");
    const audits = (await env.DB.prepare("SELECT details FROM audit_log WHERE action = 'set_project_membership' ORDER BY created_at").all<{ details: string }>()).results;
    expect(audits.map((a) => JSON.parse(a.details))).toEqual([
      { project_id: project, step: "changed", role: "lead" },
      { project_id: project, step: "changed", role: "member" },
    ]);
    expect(await post({ _action: "setLead", membershipId, lead: "0", shown_role: "lead" })).toMatchObject({ ok: false });
  });

  it("each member shows their standing read-only and the Lead pill only for leads", async () => {
    await seedMember(project, ana.id, "member");
    const html = await render(await load());
    expect(html).toMatch(/data-pill="reviewer"/);
    expect((html.match(/data-pill="lead"/g) ?? []).length).toBe(1);
    expect(html).not.toContain('name="role"');
    expect(text(html)).toContain("A person's standing is set by a Cataloguing admin");
  });

  it("es: Make lead reads Nombrar coordinadora for ella and Nombrar coordinador/a when not set", async () => {
    await seedMember(project, ana.id, "member");
    await seedMember(project, pedro.id, "member");
    const html = text(await render(await load(), "es"));
    expect(html).toContain("Nombrar coordinadora");
    expect(html).toContain("Nombrar coordinador/a");
  });
  it("a grant-holder member with no stored standing shows the federation's default Cataloguer", async () => {
    const id = crypto.randomUUID();
    await db.insert(schema.users).values({ id, tenantId: SECOND_TEST_TENANT_ID, email: "grant@example.test", name: "Gabriel Grant", createdAt: T0, updatedAt: T0 });
    await db.insert(schema.federationMemberships).values({ id: crypto.randomUUID(), userId: id, federationId: DEFAULT_TEST_FEDERATION_ID, role: "staff", createdAt: T0 });
    await seedMember(project, id, "member");
    const data = await load();
    expect(data.members.find((m: { userId: string }) => m.userId === id)).toMatchObject({ standing: "cataloguer" });
  });
});

// @version v0.12.0
