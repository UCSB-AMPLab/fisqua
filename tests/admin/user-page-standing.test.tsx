/**
 * Tests — a person's standing on their user page
 *
 * The user page's Cataloguing section shows the Cataloguing admin
 * checkbox and the person's standing in the workspace. This suite
 * drives the page's loader, action and markup, and pins that:
 *
 *   - a Cataloguing admin sets a standing; the page then shows it, and
 *     the access history says who set it; the migration's line reads
 *     with Fisqua as the actor;
 *   - a user manager without the Cataloguing admin's rights sees the
 *     choices disabled and is refused on post; nobody sets their own;
 *   - Volunteer is disabled with the reason when volunteers are off,
 *     and refused on post;
 *   - the Cataloguer checkbox is gone, the Cataloguing admin checkbox
 *     stays;
 *   - pronouns show read-only in Profile and cannot be posted here;
 *   - the projects block lists only the projects the person leads;
 *   - access history written before standings still reads;
 *   - in Spanish, role labels take the person's form;
 *   - a grant-holder's page in a member workspace shows the federation's
 *     default and accepts only the standing;
 *   - a Cataloguing admin with no other admin flag opens the page, sees
 *     only the Cataloguing section, and sets a standing, for a person of
 *     the workspace and for a grant-holder;
 *   - a grant-holder's page shows a viewer only the sections their flags
 *     give them: a federation steward with no workspace flag gets no
 *     standing, led projects or cataloguing history;
 *   - the standing choice and the baseline the form posts come from the
 *     same loader value: a revalidation that brings a new baseline
 *     drops the viewer's unsaved choice, and so does moving to another
 *     person with the same stored standing.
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
import {
  applyMigrations,
  cleanDatabase,
  DEFAULT_TEST_FEDERATION_ID,
  DEFAULT_TEST_TENANT_ID as T,
  SECOND_TEST_TENANT_ID,
} from "../helpers/db";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedMember, seedProject } from "../helpers/project-volumes";
import {
  grantContext,
  impersonationContext,
  tenantContext,
  userContext,
  type ImpersonatingState,
  type Tenant,
  type User,
} from "../../app/context";
import UserDetailPage, { action, loader } from "../../app/routes/_auth.admin.users.$id";
import { reconcileChoice, reconcileShown, standingFormKey } from "../../app/lib/shown-value";
import { PLATFORM_TENANT_ID } from "../../app/lib/tenant";

type Db = ReturnType<typeof drizzle>;
const T0 = 1_800_000_000_000;
const OPERATOR: ImpersonatingState = { role: "isAdmin", sessionId: "s-1", lastActivityAt: T0 };

const tenantOn = (overrides: Partial<Tenant> = {}) =>
  makeTenantContext({ workSystemEnabled: true, volunteersEnabled: true, ...overrides });

async function context(user: User, lang: "en" | "es", tenant: Tenant, impersonation: ImpersonatingState | null = null) {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, tenant);
  ctx.set(grantContext, null);
  ctx.set(impersonationContext, impersonation);
  (ctx as any).cloudflare = { env };
  const { i18nextMiddleware } = await import("../../app/middleware/i18next");
  await (i18nextMiddleware as any)(
    { request: new Request(`http://localhost/admin/users/x?lang=${lang}`), params: {}, context: ctx },
    async () => new Response(null),
  );
  return ctx;
}

async function post(
  user: User,
  targetId: string,
  fields: Record<string, string>,
  opts: { tenant?: Tenant; impersonation?: ImpersonatingState | null } = {},
): Promise<any> {
  const request = new Request(`http://localhost/admin/users/${targetId}?lang=en`, { method: "POST", body: new URLSearchParams(fields) });
  try {
    const result = await action({
      request,
      params: { id: targetId },
      context: await context(user, "en", opts.tenant ?? tenantOn(), opts.impersonation ?? null),
    } as any);
    return result instanceof Response ? result.status : result;
  } catch (e) {
    if (e instanceof Response) return e.status;
    throw e;
  }
}

async function load(user: User, targetId: string, lang: "en" | "es" = "en", tenant: Tenant = tenantOn()): Promise<any> {
  return loader({ request: new Request("http://localhost/"), params: { id: targetId }, context: await context(user, lang, tenant) } as any);
}

async function render(loaderData: unknown, targetId: string, lang: "en" | "es" = "en"): Promise<string> {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({
    lng: lang, fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false },
  });
  const path = `/admin/users/${targetId}`;
  const Stub = createRoutesStub([
    { path, Component: () => React.createElement(UserDetailPage as React.ComponentType<any>, { loaderData, params: { id: targetId }, matches: [] }) },
  ]);
  return renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: [path] })));
}

const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ");
/** The `<input>` tag of the standing radio with `value`, whatever its attribute order. */
const standingInput = (html: string, value: string) =>
  [...html.matchAll(/<input[^>]*>/g)].map((m) => m[0]).find((tag) => tag.includes('name="standing"') && tag.includes(`value="${value}"`))!;

async function seedUser(db: Db, name: string, flags: Partial<typeof schema.users.$inferInsert> = {}, tenantId = T): Promise<User> {
  const id = crypto.randomUUID();
  const email = `${name.toLowerCase().replace(/\s+/g, "-")}-${id.slice(0, 6)}@example.test`;
  await db.insert(schema.users).values({ id, tenantId, email, name, createdAt: T0, updatedAt: T0, ...flags });
  const { createdAt: _c, updatedAt: _u, ...userFlags } = flags as Record<string, unknown>;
  return makeUserContext({ id, tenantId, email, name, ...(userFlags as Partial<User>) });
}

const standingOf = async (tenantId: string, userId: string) =>
  (await env.DB.prepare("SELECT standing FROM workspace_standings WHERE tenant_id = ? AND user_id = ?").bind(tenantId, userId).first<{ standing: string | null }>())?.standing;
const setStanding = (tenantId: string, userId: string, standing: string | null) =>
  env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, ?, 1)").bind(tenantId, userId, standing).run();

describe("the user page: standing", () => {
  let db: Db;
  let admin: User;
  let target: User;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    db = drizzle(env.DB);
    admin = await seedUser(db, "Pilar Ramírez", { isAdmin: true, isCollabAdmin: true });
    target = await seedUser(db, "Eduardo Castro", { pronouns: "he" });
    await setStanding(T, target.id, "cataloguer");
  });

  it("a Cataloguing admin sets a standing; the page then shows it and the history line", async () => {
    expect(await post(admin, target.id, { _action: "setStanding", standing: "reviewer", standingShown: "cataloguer" })).toMatchObject({ ok: true });
    expect(await standingOf(T, target.id)).toBe("reviewer");
    const data = await load(admin, target.id);
    expect(data.standing).toMatchObject({ value: "reviewer", source: "workspace", canSet: true });
    const html = text(await render(data, target.id));
    expect(html).toContain("Standing set to Reviewer by Pilar Ramírez");
    expect(standingInput(await render(data, target.id), "reviewer")).toContain("checked");
  });

  it("the migrated line reads with Fisqua as the actor", async () => {
    await env.DB.prepare(
      "INSERT INTO audit_log (id, created_at, actor_user_id, actor_user_id_text, actor_tenant_id, action, target_tenant_id, target_object_kind, target_object_id, details) VALUES ('m-1', 1, NULL, 'Fisqua', ?, 'set_standing', ?, 'user', ?, ?)",
    ).bind(PLATFORM_TENANT_ID, T, target.id, JSON.stringify({ from: "unset", to: "cataloguer", migrated: true })).run();
    const html = text(await render(await load(admin, target.id), target.id));
    expect(html).toContain("Given the Cataloguer standing when standings replaced project roles");
  });

  it("a user manager without collab admin sees the radios disabled and is refused on post", async () => {
    const manager = await seedUser(db, "Mara Manager", { isUserManager: true });
    const data = await load(manager, target.id);
    expect(data.standing.canSet).toBe(false);
    const html = await render(data, target.id);
    expect(standingInput(html, "reviewer")).toContain("disabled");
    expect(await post(manager, target.id, { _action: "setStanding", standing: "reviewer", standingShown: "cataloguer" })).toBe(403);
    expect(await standingOf(T, target.id)).toBe("cataloguer");
  });

  it("nobody sets their own standing, nor during an operator session", async () => {
    expect(await post(admin, admin.id, { _action: "setStanding", standing: "reviewer", standingShown: "unset" })).toMatchObject({ ok: false });
    expect(await standingOf(T, admin.id)).toBeUndefined();
    expect(
      await post(admin, target.id, { _action: "setStanding", standing: "reviewer", standingShown: "cataloguer" }, { impersonation: OPERATOR }),
    ).toMatchObject({ ok: false });
    expect(await standingOf(T, target.id)).toBe("cataloguer");
    expect((await load(admin, admin.id)).standing.canSet).toBe(false);
  });

  it("Volunteer is disabled with the reason when volunteers are off, and refused on post", async () => {
    const off = tenantOn({ volunteersEnabled: false });
    const html = await render(await load(admin, target.id, "en", off), target.id);
    expect(standingInput(html, "volunteer")).toContain("disabled");
    expect(standingInput(html, "reviewer")).not.toContain("disabled");
    expect(text(html)).toContain("Volunteers are off in this workspace.");
    expect(
      await post(admin, target.id, { _action: "setStanding", standing: "volunteer", standingShown: "cataloguer" }, { tenant: off }),
    ).toMatchObject({ ok: false, error: "Volunteers are off in this workspace." });
    expect(await standingOf(T, target.id)).toBe("cataloguer");
  });

  it("a stale post lands nothing and says so", async () => {
    expect(await post(admin, target.id, { _action: "setStanding", standing: "reviewer", standingShown: "volunteer" })).toMatchObject({
      ok: false,
      error: "Someone changed this standing while you had the page open.",
    });
  });

  it("the Cataloguer checkbox is gone; the Cataloguing admin checkbox stays", async () => {
    const data = await load(admin, target.id);
    expect(data.roles.cataloguing.map((r: { key: string }) => r.key)).toEqual(["cataloguing_admin"]);
    const html = await render(data, target.id);
    expect(html).toContain('name="isCollabAdmin"');
    expect(html).not.toContain('name="isCataloguer"');
  });

  it("pronouns show read-only in Profile and cannot be posted here", async () => {
    const html = text(await render(await load(admin, target.id), target.id));
    expect(html).toContain("he/him");
    expect(html).toContain("Only this person can set their pronouns, in their own settings.");
    expect(await post(admin, target.id, { _action: "updateProfile", name: "Eduardo Castro", email: target.email, pronouns: "she" })).toBe(400);
    expect((await env.DB.prepare("SELECT pronouns FROM users WHERE id = ?").bind(target.id).first<{ pronouns: string }>())!.pronouns).toBe("he");
  });

  it("the projects block says 'Lead on 1 project' and lists only the led project", async () => {
    const led = await seedProject(admin.id);
    const other = await seedProject(admin.id);
    await env.DB.prepare("UPDATE projects SET name = 'Fondo Led' WHERE id = ?").bind(led).run();
    await env.DB.prepare("UPDATE projects SET name = 'Fondo Member' WHERE id = ?").bind(other).run();
    await seedMember(led, target.id, "lead");
    await seedMember(other, target.id, "member");
    const data = await load(admin, target.id);
    expect(data.ledProjects.map((p: { name: string }) => p.name)).toEqual(["Fondo Led"]);
    const html = await render(data, target.id);
    expect(text(html)).toContain("Lead on 1 project");
    expect(html).toContain(`href="/projects/${led}"`);
    expect(html).not.toContain("Fondo Member");
    expect(html).not.toContain('value="assignToProject"');
    expect(await post(admin, target.id, { _action: "assignToProject", projectId: other, role: "member" })).toMatchObject({ ok: false });
  });

  it("an old isCataloguer grant and an old 'Added as Reviewer' line still read", async () => {
    const project = await seedProject(admin.id);
    await env.DB.prepare("UPDATE projects SET name = 'Fondo Viejo' WHERE id = ?").bind(project).run();
    const insert = (id: string, actionName: string, details: unknown) =>
      env.DB.prepare(
        "INSERT INTO audit_log (id, created_at, actor_user_id, actor_user_id_text, actor_tenant_id, action, target_tenant_id, target_object_kind, target_object_id, details) VALUES (?, 2, ?, 'x', ?, ?, ?, 'user', ?, ?)",
      ).bind(id, admin.id, T, actionName, T, target.id, JSON.stringify(details)).run();
    await insert("h-1", "set_user_role", { flag: "isCataloguer", step: "granted" });
    await insert("h-2", "set_project_membership", { project_id: project, step: "added", role: "reviewer" });
    const html = text(await render(await load(admin, target.id), target.id));
    expect(html).toContain("Cataloguer granted by Pilar Ramírez");
    expect(html).toContain("Added to Fondo Viejo as Reviewer by Pilar Ramírez");
  });

  it("new membership lines read as added, made lead and removed as lead", async () => {
    const project = await seedProject(admin.id);
    await env.DB.prepare("UPDATE projects SET name = 'Fondo Nuevo' WHERE id = ?").bind(project).run();
    const insert = (id: string, details: unknown) =>
      env.DB.prepare(
        "INSERT INTO audit_log (id, created_at, actor_user_id, actor_user_id_text, actor_tenant_id, action, target_tenant_id, target_object_kind, target_object_id, details) VALUES (?, 3, ?, 'x', ?, 'set_project_membership', ?, 'user', ?, ?)",
      ).bind(id, admin.id, T, T, target.id, JSON.stringify(details)).run();
    await insert("n-1", { project_id: project, step: "added", role: "member" });
    await insert("n-2", { project_id: project, step: "changed", role: "lead" });
    await insert("n-3", { project_id: project, step: "changed", role: "member" });
    const html = text(await render(await load(admin, target.id), target.id));
    expect(html).toContain("Added to Fondo Nuevo by Pilar Ramírez");
    expect(html).toContain("Made lead of Fondo Nuevo by Pilar Ramírez");
    expect(html).toContain("Removed as lead of Fondo Nuevo by Pilar Ramírez");
  });

  it("es: role labels take the target's form (Administradora de catalogación for ella)", async () => {
    const ana = await seedUser(db, "Ana Ortiz", { pronouns: "she", isCollabAdmin: true });
    await setStanding(T, ana.id, "reviewer");
    const html = text(await render(await load(admin, ana.id, "es"), ana.id, "es"));
    expect(html).toContain("Administradora de catalogación");
    expect(html).toContain("Revisora");
  });

  it("a grant-holder's page in a member workspace shows the default mark and accepts setStanding only", async () => {
    const holder = await seedUser(db, "Gabriel Grant", {}, SECOND_TEST_TENANT_ID);
    await db.insert(schema.federationMemberships).values({
      id: crypto.randomUUID(), userId: holder.id, federationId: DEFAULT_TEST_FEDERATION_ID, role: "staff", createdAt: T0,
    });
    const data = await load(admin, holder.id);
    expect(data.grantHolder).toBe(true);
    expect(data.standing).toMatchObject({ value: "cataloguer", source: "federation_default", canSet: true });
    const html = text(await render(data, holder.id));
    expect(html).toContain("Default from the federation");
    expect(await post(admin, holder.id, { _action: "updateProfile", name: "X", email: "x@example.test" })).toBe(404);
    expect(await post(admin, holder.id, { _action: "updateRoles" })).toBe(404);
    expect(
      await post(admin, holder.id, { _action: "setStanding", standing: "none", standingShown: "federation_default" }),
    ).toMatchObject({ ok: true });
    expect(await standingOf(T, holder.id)).toBeNull();
    expect((await load(admin, holder.id)).standing).toMatchObject({ value: null, source: "workspace" });
  });
  async function seedGrantHolder() {
    const holder = await seedUser(db, "Gabriel Grant", {}, SECOND_TEST_TENANT_ID);
    await db.insert(schema.federationMemberships).values({
      id: crypto.randomUUID(), userId: holder.id, federationId: DEFAULT_TEST_FEDERATION_ID, role: "staff", createdAt: T0,
    });
    return holder;
  }

  it("a Cataloguing admin with no other admin flag sees only Cataloguing and sets standings, at home and for a grant-holder", async () => {
    const collab = await seedUser(db, "Clara Collab", { isCollabAdmin: true });
    const data = await load(collab, target.id);
    expect(data.sections).toEqual(["cataloguing"]);
    expect(data.canManageUser).toBe(false);
    expect(data.standing).toMatchObject({ canSet: true });
    expect(await post(collab, target.id, { _action: "setStanding", standing: "reviewer", standingShown: "cataloguer" })).toMatchObject({ ok: true });
    expect(await standingOf(T, target.id)).toBe("reviewer");
    expect(await post(collab, target.id, { _action: "updateProfile", name: "X", email: target.email })).toBe(403);
    const holder = await seedGrantHolder();
    expect((await load(collab, holder.id)).standing).toMatchObject({ canSet: true, source: "federation_default" });
    expect(await post(collab, holder.id, { _action: "setStanding", standing: "volunteer", standingShown: "federation_default" })).toMatchObject({ ok: true });
    expect(await standingOf(T, holder.id)).toBe("volunteer");
  });

  it("a grant-holder's page shows a federation steward with no workspace flag no cataloguing data", async () => {
    // A steward at home in this workspace, with no workspace flag.
    const viewer = await seedUser(db, "Sara Steward");
    await db.insert(schema.federationMemberships).values({
      id: crypto.randomUUID(), userId: viewer.id, federationId: DEFAULT_TEST_FEDERATION_ID, role: "steward", createdAt: T0,
    });
    const holder = await seedGrantHolder();
    await env.DB.prepare(
      "INSERT INTO audit_log (id, created_at, actor_user_id, actor_user_id_text, actor_tenant_id, action, target_tenant_id, target_object_kind, target_object_id, details) VALUES ('g-1', 1, ?, 'x', ?, 'set_standing', ?, 'user', ?, ?)",
    ).bind(admin.id, T, T, holder.id, JSON.stringify({ from: "federation_default", to: "reviewer" })).run();
    const homeData = await load(viewer, target.id);
    expect(homeData.sections).not.toContain("cataloguing");
    const data = await load(viewer, holder.id);
    expect(data.sections).not.toContain("cataloguing");
    expect(data.standing).toBeNull();
    expect(data.ledProjects).toEqual([]);
    expect(data.history.filter((e: { kind: string }) => e.kind.startsWith("standing"))).toEqual([]);
  });

  it("the standing choice and its posted baseline come from one loader value", async () => {
    // A picks Reviewer while the page showed Cataloguer; B then sets no
    // standing; a revalidation brings the new baseline.
    const edited = { shown: "cataloguer", value: "reviewer" };
    expect(reconcileShown(edited, "cataloguer")).toBe(edited);
    expect(reconcileShown(edited, "none")).toEqual({ shown: "none", value: "none" });
    // As rendered, the checked choice is the baseline the form posts.
    await env.DB.prepare("UPDATE workspace_standings SET standing = NULL WHERE user_id = ?").bind(target.id).run();
    const html = await render(await load(admin, target.id), target.id);
    expect(html).toMatch(/name="standingShown" value="none"/);
    expect(standingInput(html, "none")).toContain("checked");
    expect(standingInput(html, "cataloguer")).not.toContain("checked");
  });
  it("an unsaved choice on one person does not carry over to another with the same stored standing", () => {
    // A picks Reviewer on Ana (Cataloguer), then opens Ben (Cataloguer too).
    const onAna = { shown: standingFormKey("ana", "cataloguer"), value: "reviewer" };
    expect(standingFormKey("ana", "cataloguer")).not.toBe(standingFormKey("ben", "cataloguer"));
    expect(reconcileChoice(onAna, standingFormKey("ben", "cataloguer"), "cataloguer")).toEqual({
      shown: standingFormKey("ben", "cataloguer"),
      value: "cataloguer",
    });
    expect(reconcileChoice(onAna, standingFormKey("ana", "cataloguer"), "cataloguer")).toBe(onAna);
  });
});

// @version v0.12.0
