/**
 * Tests — the workspace's standing project for authority work
 *
 * This suite pins `ensureStandingProject`
 * (`app/lib/projects.server.ts`) and the project settings page's
 * refusals for it:
 *
 *   - the first call makes the standing project with the caller as
 *     its Lead and marks it in its settings; later calls return it;
 *   - two calls at once end with one project;
 *   - the project is listed like any other;
 *   - its name is in the workspace's default language: «Autoridades:
 *     <workspace>» in Spanish, "Authorities: <workspace>" in English;
 *   - every settings writer keeps the mark (the settings form, the
 *     document subtypes, cleared or not);
 *   - its settings page refuses to archive, restore, delete or rename
 *     it, and saving its settings keeps the mark.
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
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { ensureStandingProject, getUserProjects, isStandingProject } from "../../app/lib/projects.server";

const tenant = () => makeTenantContext({ id: T, name: "Neogranadina", workSystemEnabled: true });
const db = () => drizzle(env.DB);

async function settingsAction(user: User, projectId: string, fields: Array<[string, string]>) {
  const page = await import("../../app/routes/_auth.projects.$id.settings");
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, tenant());
  (ctx as any).cloudflare = { env };
  await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any, async () => new Response(null));
  const body = new FormData();
  for (const [k, v] of fields) body.append(k, v);
  try {
    return (await page.action({ request: new Request(`http://neogranadina.fisqua.test/projects/${projectId}/settings`, { method: "POST", body }), context: ctx, params: { id: projectId } } as any)) as any;
  } catch (e) {
    if (e instanceof Response) return { status: e.status };
    throw e;
  }
}

describe("the standing project", () => {
  let lead: User;
  let other: User;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    lead = makeUserContext({ id: (await createTestUser({ name: "lead" })).id, isAdmin: true, isSuperAdmin: true });
    other = makeUserContext({ id: (await createTestUser({ name: "other" })).id, isAdmin: true });
  });

  it("is made once, named for the workspace, with its first caller as Lead", async () => {
    const first = await ensureStandingProject(db(), tenant(), lead.id);
    expect(first).toMatchObject({ name: "Autoridades: Neogranadina", tenantId: T, createdBy: lead.id });
    expect(isStandingProject(first.settings)).toBe(true);
    const role = await env.DB.prepare("SELECT role FROM project_members WHERE project_id = ? AND user_id = ?").bind(first.id, lead.id).first<{ role: string }>();
    expect(role!.role).toBe("lead");
    const again = await ensureStandingProject(db(), tenant(), other.id);
    expect(again.id).toBe(first.id);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM project_members WHERE project_id = ?").bind(first.id).first<{ n: number }>())!.n).toBe(1);
  });

  it("ends with one project when two callers make it at once", async () => {
    const [x, y] = await Promise.all([ensureStandingProject(db(), tenant(), lead.id), ensureStandingProject(db(), tenant(), other.id)]);
    expect(x.id).toBe(y.id);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM projects WHERE tenant_id = ?").bind(T).first<{ n: number }>())!.n).toBe(1);
  });

  it("is listed like any project", async () => {
    const p = await ensureStandingProject(db(), tenant(), lead.id);
    const listed = await getUserProjects(db(), T, lead.id, true);
    expect(listed.map((r: { id: string }) => r.id)).toContain(p.id);
  });

  it("is named in the workspace's default language", async () => {
    const es = await ensureStandingProject(db(), { ...tenant(), defaultLocale: "es" }, lead.id);
    expect(es.name).toBe("Autoridades: Neogranadina");
    await env.DB.prepare("DELETE FROM project_members").run();
    await env.DB.prepare("DELETE FROM projects").run();
    const en = await ensureStandingProject(db(), { ...tenant(), defaultLocale: "en" }, lead.id);
    expect(en.name).toBe("Authorities: Neogranadina");
  });

  it("keeps its mark through every settings writer", async () => {
    const p = await ensureStandingProject(db(), tenant(), lead.id);
    const marked = async () => isStandingProject((await env.DB.prepare("SELECT settings FROM projects WHERE id = ?").bind(p.id).first<{ settings: string }>())!.settings);
    await settingsAction(lead, p.id, [["_action", "updateDocumentSubtypes"], ["documentSubtypes", "Carta"]]);
    expect(await marked()).toBe(true);
    await settingsAction(lead, p.id, [["_action", "updateDocumentSubtypes"], ["documentSubtypes", ""]]);
    expect(await marked()).toBe(true);
    await settingsAction(lead, p.id, [["_action", "updateSettings"], ["name", p.name], ["settings", ""]]);
    expect(await marked()).toBe(true);
  });

  it("for headings cannot be archived, restored, deleted or renamed either", async () => {
    const p = await ensureStandingProject(db(), tenant(), lead.id, { mark: "headings" });
    for (const intent of ["archiveProject", "restoreProject", "deleteProject"]) {
      expect(await settingsAction(lead, p.id, [["_action", intent]])).toMatchObject({ ok: false, error: "standing_project" });
    }
    expect(await settingsAction(lead, p.id, [["_action", "updateSettings"], ["name", "Something else"]])).toMatchObject({ ok: false, error: "standing_project" });
    await settingsAction(lead, p.id, [["_action", "updateSettings"], ["name", p.name], ["settings", "{}"]]);
    expect((await env.DB.prepare("SELECT settings FROM projects WHERE id = ?").bind(p.id).first<{ settings: string }>())!.settings).toBe('{"standing":"headings"}');
  });

  it("cannot be archived, restored, deleted or renamed, and keeps its mark when its settings are saved", async () => {
    const p = await ensureStandingProject(db(), tenant(), lead.id);
    for (const intent of ["archiveProject", "restoreProject", "deleteProject"]) {
      expect(await settingsAction(lead, p.id, [["_action", intent]])).toMatchObject({ ok: false, error: "standing_project" });
    }
    expect(await settingsAction(lead, p.id, [["_action", "updateSettings"], ["name", "Something else"]])).toMatchObject({ ok: false, error: "standing_project" });
    expect(await settingsAction(lead, p.id, [["_action", "updateSettings"], ["name", p.name], ["description", "Pairs and splits"], ["settings", "{}"]])).toMatchObject({ ok: true });
    const row = await env.DB.prepare("SELECT name, settings, archived_at, description FROM projects WHERE id = ?").bind(p.id).first<{ name: string; settings: string; archived_at: number | null; description: string }>();
    expect(row).toMatchObject({ name: "Autoridades: Neogranadina", archived_at: null, description: "Pairs and splits" });
    expect(isStandingProject(row!.settings)).toBe(true);
  });
});

// @version v0.12.0
