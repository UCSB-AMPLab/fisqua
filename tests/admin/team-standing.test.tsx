/**
 * Tests — standings on the Team page
 *
 * The Cataloguing admin's Team page lists the workspace's cataloguing
 * people with their standing, a legend that counts each standing, and a
 * Set standing popover per row; it adds people to projects and removes
 * them, with an audit row each time. This suite drives the page's
 * loader, action and markup, and pins that:
 *
 *   - a person with a standing is listed with its pill; a reader only
 *     is not listed;
 *   - the legend counts people per standing and shows the empty lines;
 *   - setting a standing from the popover lands with its audit row; a
 *     stale post lands nothing; Volunteer is disabled with its reason
 *     when volunteers are off;
 *   - assigning to a project writes a member row and its audit row,
 *     and "Add as lead" writes a lead row;
 *   - projects on this page carry no Lead pill;
 *   - a grant-holder is listed with the federation's default mark.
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
import { grantContext, impersonationContext, tenantContext, userContext, type Tenant, type User } from "../../app/context";
import TeamPage, { action, loader } from "../../app/routes/_auth.admin.cataloguing.team";

type Db = ReturnType<typeof drizzle>;
const T0 = 1_800_000_000_000;

const tenantOn = (overrides: Partial<Tenant> = {}) =>
  makeTenantContext({ workSystemEnabled: true, volunteersEnabled: true, ...overrides });

async function context(user: User, tenant: Tenant) {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, tenant);
  ctx.set(grantContext, null);
  ctx.set(impersonationContext, null);
  (ctx as any).cloudflare = { env };
  const { i18nextMiddleware } = await import("../../app/middleware/i18next");
  await (i18nextMiddleware as any)(
    { request: new Request("http://localhost/admin/cataloguing/team?lang=en"), params: {}, context: ctx },
    async () => new Response(null),
  );
  return ctx;
}

const load = async (user: User, tenant = tenantOn()) =>
  loader({ request: new Request("http://localhost/admin/cataloguing/team"), params: {}, context: await context(user, tenant) } as any) as Promise<any>;

async function post(user: User, fields: Record<string, string>, tenant = tenantOn()): Promise<any> {
  const request = new Request("http://localhost/admin/cataloguing/team?lang=en", { method: "POST", body: new URLSearchParams(fields) });
  try {
    return await action({ request, params: {}, context: await context(user, tenant) } as any);
  } catch (e) {
    if (e instanceof Response) return e.status;
    throw e;
  }
}

async function render(loaderData: unknown): Promise<string> {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: "en", fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
  const path = "/admin/cataloguing/team";
  const Stub = createRoutesStub([
    { path, Component: () => React.createElement(TeamPage as React.ComponentType<any>, { loaderData, params: {}, matches: [] }) },
  ]);
  return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: [path] })));
}

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const radios = (html: string, value: string) =>
  [...html.matchAll(/<input[^>]*>/g)].map((m) => m[0]).filter((tag) => tag.includes('name="standing"') && tag.includes(`value="${value}"`));

async function seedUser(db: Db, name: string, flags: Partial<typeof schema.users.$inferInsert> = {}, tenantId = T): Promise<User> {
  const id = crypto.randomUUID();
  const email = `${name.toLowerCase().replace(/\s+/g, "-")}-${id.slice(0, 6)}@example.test`;
  await db.insert(schema.users).values({ id, tenantId, email, name, createdAt: T0, updatedAt: T0, ...flags });
  const { createdAt: _c, updatedAt: _u, ...userFlags } = flags as Record<string, unknown>;
  return makeUserContext({ id, tenantId, email, name, ...(userFlags as Partial<User>) });
}

const setStanding = (userId: string, standing: string | null) =>
  env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, ?, 1)").bind(T, userId, standing).run();
const standingOf = async (userId: string) =>
  (await env.DB.prepare("SELECT standing FROM workspace_standings WHERE tenant_id = ? AND user_id = ?").bind(T, userId).first<{ standing: string | null }>())?.standing;

describe("the Team page: standings", () => {
  let db: Db;
  let admin: User;
  let erica: User;
  let jairo: User;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    db = drizzle(env.DB);
    admin = await seedUser(db, "Pilar Ramírez", { isCollabAdmin: true });
    erica = await seedUser(db, "Erica López", { pronouns: "she" });
    jairo = await seedUser(db, "Jairo Melo", { isArchiveUser: true });
    await setStanding(erica.id, "cataloguer");
  });

  it("lists Erica López with the Cataloguer pill and Jairo Melo, a reader only, not at all", async () => {
    const data = await load(admin);
    expect(data.team.map((m: { name: string }) => m.name)).toContain("Erica López");
    expect(data.team.map((m: { id: string }) => m.id)).not.toContain(jairo.id);
    expect(data.team.find((m: { id: string }) => m.id === erica.id)).toMatchObject({ standing: "cataloguer", pronouns: "she" });
    const html = await render(data);
    expect(html).toMatch(/data-pill="cataloguer"[^>]*>Cataloguer</);
    expect(text(html)).toContain("Erica López she/her");
  });

  it("the legend counts people per standing and shows the empty lines", async () => {
    const html = text(await render(await load(admin)));
    expect(html).toContain("Standings");
    expect(html).toContain("1 person");
    expect(html).toContain("No one has the Reviewer standing yet.");
    expect(html).toContain("No one has the Volunteer standing yet.");
  });

  it("setStanding from the popover lands with its audit row", async () => {
    expect(await post(admin, { _action: "setStanding", userId: erica.id, standing: "reviewer", standingShown: "cataloguer" })).toMatchObject({ ok: true });
    expect(await standingOf(erica.id)).toBe("reviewer");
    const row = await env.DB.prepare("SELECT details FROM audit_log WHERE action = 'set_standing'").first<{ details: string }>();
    expect(JSON.parse(row!.details)).toEqual({ from: "cataloguer", to: "reviewer" });
  });

  it("a stale popover post lands nothing", async () => {
    expect(await post(admin, { _action: "setStanding", userId: erica.id, standing: "reviewer", standingShown: "volunteer" })).toMatchObject({ ok: false });
    expect(await standingOf(erica.id)).toBe("cataloguer");
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_log").first<{ n: number }>())!.n).toBe(0);
  });

  it("Volunteer is disabled with the reason when volunteers are off", async () => {
    const off = tenantOn({ volunteersEnabled: false });
    const html = await render(await load(admin, off));
    expect(radios(html, "volunteer").length).toBeGreaterThan(0);
    for (const tag of radios(html, "volunteer")) expect(tag).toContain("disabled");
    expect(text(html)).toContain("Volunteers are off in this workspace.");
    expect(await post(admin, { _action: "setStanding", userId: erica.id, standing: "volunteer", standingShown: "cataloguer" }, off)).toMatchObject({ ok: false });
  });

  it("assign to project writes a member row and a set_project_membership audit row; 'Add as lead' writes lead", async () => {
    const p1 = await seedProject(admin.id);
    const p2 = await seedProject(admin.id);
    expect(await post(admin, { _action: "assignToProject", userId: erica.id, projectId: p1 })).toMatchObject({ ok: true });
    expect(await post(admin, { _action: "assignToProject", userId: erica.id, projectId: p2, asLead: "1" })).toMatchObject({ ok: true });
    const rows = (await env.DB.prepare("SELECT project_id, role FROM project_members WHERE user_id = ?").bind(erica.id).all<{ project_id: string; role: string }>()).results;
    expect(Object.fromEntries(rows.map((r) => [r.project_id, r.role]))).toEqual({ [p1]: "member", [p2]: "lead" });
    const audits = (await env.DB.prepare("SELECT details FROM audit_log WHERE action = 'set_project_membership'").all<{ details: string }>()).results;
    expect(audits.map((a) => JSON.parse(a.details).role).sort()).toEqual(["lead", "member"]);
  });

  it("projects on this page carry no Lead pill", async () => {
    const p1 = await seedProject(admin.id);
    await seedMember(p1, erica.id, "lead");
    const html = await render(await load(admin));
    expect(html).not.toContain('data-pill="lead"');
  });

  it("lists a grant-holder with the federation's default mark", async () => {
    const holder = await seedUser(db, "Gabriel Grant", {}, SECOND_TEST_TENANT_ID);
    await db.insert(schema.federationMemberships).values({
      id: crypto.randomUUID(), userId: holder.id, federationId: DEFAULT_TEST_FEDERATION_ID, role: "staff", createdAt: T0,
    });
    const data = await load(admin);
    expect(data.team.find((m: { id: string }) => m.id === holder.id)).toMatchObject({ standing: "cataloguer", standingSource: "federation_default" });
    expect(text(await render(data))).toContain("Default from the federation");
    expect(await post(admin, { _action: "setStanding", userId: holder.id, standing: "reviewer", standingShown: "federation_default" })).toMatchObject({ ok: true });
    expect(await standingOf(holder.id)).toBe("reviewer");
  });
  it("each popover's checked choice is the baseline it posts", async () => {
    const holder = await seedUser(db, "Gabriel Grant", {}, SECOND_TEST_TENANT_ID);
    await db.insert(schema.federationMemberships).values({
      id: crypto.randomUUID(), userId: holder.id, federationId: DEFAULT_TEST_FEDERATION_ID, role: "staff", createdAt: T0,
    });
    const html = await render(await load(admin));
    const formOf = (id: string) => html.slice(html.indexOf(`name="userId" value="${id}"`)).split("</form>")[0];
    expect(formOf(erica.id)).toMatch(/name="standingShown" value="cataloguer"/);
    expect(radios(formOf(erica.id), "cataloguer")[0]).toContain("checked");
    expect(formOf(holder.id)).toMatch(/name="standingShown" value="federation_default"/);
    expect(radios(formOf(holder.id), "cataloguer")[0]).toContain("checked");
  });
});

// @version v0.12.0
