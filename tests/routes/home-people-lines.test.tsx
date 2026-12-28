/**
 * Tests — Home says which standing a person holds and how many projects they lead
 *
 * Under Home's heading, Fisqua shows the viewer's standing, as a pill in
 * their own form, and how many of this workspace's unarchived projects
 * they lead. This suite drives the Home loader and renders the lines,
 * and pins that:
 *
 *   - a person who leads one project reads "You're lead on 1 project",
 *     and a person who leads none reads nothing about leading;
 *   - in Spanish the line reads «Coordinas 2 proyectos»;
 *   - the standing shows the pill in the viewer's form, and nothing
 *     shows with no standing.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { RouterContextProvider } from "react-router";
import resources from "../../app/locales";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedMember, seedProject } from "../helpers/project-volumes";
import { grantContext, impersonationContext, tenantContext, userContext, type User } from "../../app/context";
import { HomePeopleLines, loader } from "../../app/routes/_auth.dashboard";

async function context(user: User) {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ workSystemEnabled: true }));
  ctx.set(grantContext, null);
  ctx.set(impersonationContext, null);
  (ctx as any).cloudflare = { env };
  return ctx;
}

async function render(node: React.ReactElement, lang: "en" | "es" = "en"): Promise<string> {
  const inst = i18next.createInstance();
  await (inst.init as (opts: unknown) => Promise<unknown>)({ lng: lang, fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
  return renderToStaticMarkup(<I18nextProvider i18n={inst}>{node}</I18nextProvider>).replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ").trim();
}

describe("Home: standing and lead lines", () => {
  let eduardo: User;
  let erica: User;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    const e = await createTestUser({ name: "Eduardo Castro" });
    const r = await createTestUser({ name: "Erica López" });
    eduardo = makeUserContext({ id: e.id, name: e.name, standing: "cataloguer", pronouns: "he" });
    erica = makeUserContext({ id: r.id, name: r.name, standing: "reviewer", pronouns: "she" });
    const led = await seedProject(e.id);
    const archived = await seedProject(e.id);
    const foreign = await seedProject(e.id, SECOND_TEST_TENANT_ID);
    await env.DB.prepare("UPDATE projects SET archived_at = 1 WHERE id = ?").bind(archived).run();
    await seedMember(led, e.id, "lead");
    await seedMember(archived, e.id, "lead");
    await seedMember(foreign, e.id, "lead");
    await seedMember(led, r.id, "member");
  });

  it("Home says 'You're lead on 1 project' for Eduardo Castro and nothing about leading for Erica López", async () => {
    const forEduardo = (await loader({ request: new Request("http://localhost/"), params: {}, context: await context(eduardo) } as any)) as any;
    expect(forEduardo.people).toEqual({ standing: "cataloguer", pronouns: "he", leadCount: 1 });
    expect(await render(<HomePeopleLines {...forEduardo.people} />)).toContain("You're lead on 1 project");
    const forErica = (await loader({ request: new Request("http://localhost/"), params: {}, context: await context(erica) } as any)) as any;
    expect(forErica.people.leadCount).toBe(0);
    expect(await render(<HomePeopleLines {...forErica.people} />)).not.toMatch(/lead on/);
  });

  it("es: «Coordinas 2 proyectos»", async () => {
    expect(await render(<HomePeopleLines standing="cataloguer" pronouns="he" leadCount={2} />, "es")).toContain("Coordinas 2 proyectos");
  });

  it("Your standing shows the pill in the viewer's form and is omitted with no standing", async () => {
    expect(await render(<HomePeopleLines standing="reviewer" pronouns="she" leadCount={0} />, "es")).toContain("Tu rol: Revisora");
    expect(await render(<HomePeopleLines standing="reviewer" pronouns="she" leadCount={0} />)).toContain("Your standing: Reviewer");
    expect(await render(<HomePeopleLines standing={null} pronouns={null} leadCount={0} />)).toBe("");
  });
});

// @version v0.12.0
