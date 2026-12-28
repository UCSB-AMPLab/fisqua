/**
 * Tests — Home
 *
 * This suite pins the one Home (`/dashboard`): its loader gives the
 * person's standing in effect and how many projects they lead, and,
 * where the work system is on, the counts of the line that leads to the
 * common home (their open tasks, the tasks in review they may review,
 * the open tasks on the board); a volunteer's line holds My work alone;
 * with the work system off there is no line. It also pins that the line
 * and the cards' days in a state render in the interface's language
 * alone, with no word of the other.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider, createRoutesStub } from "react-router";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import { createInstance } from "i18next";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { holdVolume, seedMember, seedProject, seedVolume } from "../helpers/project-volumes";
import { seedTaskRow } from "../helpers/task-envelope";
import { grantContext, impersonationContext, tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import resources from "../../app/locales";
import { HomeWorkLine } from "../../app/routes/_auth.dashboard";
import { DaysInState } from "../../app/components/work/task-list-row";

async function load(user: User, workSystemEnabled = true) {
  const page = await import("../../app/routes/_auth.dashboard");
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled }));
  ctx.set(grantContext, null);
  ctx.set(impersonationContext, null);
  (ctx as any).cloudflare = { env };
  await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any, async () => new Response(null));
  return (await page.loader({ request: new Request("https://neogranadina.fisqua.test/dashboard"), context: ctx, params: {} } as any)) as any;
}

async function render(lng: "en" | "es", element: React.ReactElement) {
  const i18n = createInstance();
  await i18n.init({ lng, fallbackLng: "es", resources, defaultNS: "common", interpolation: { escapeValue: false } });
  const Stub = createRoutesStub([{ path: "/", Component: () => element }]);
  return renderToStaticMarkup(
    <I18nextProvider i18n={i18n}>
      <Stub initialEntries={["/"]} />
    </I18nextProvider>,
  ).replace(/<[^>]+>/g, " ");
}

describe("Home", () => {
  let lead: User, cat: User, projectId: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const u = async (standing: User["standing"]) => makeUserContext({ id: (await createTestUser()).id, standing });
    lead = await u("cataloguer");
    cat = await u("cataloguer");
    projectId = await seedProject(lead.id);
    await seedMember(projectId, lead.id, "lead", "cataloguer");
    await seedMember(projectId, cat.id, "cataloguer");
    const task = async (state: string, reviewerId: string | null = null) => {
      const v = await seedVolume({ projectId, status: "in_progress" });
      await holdVolume(projectId, v, 1);
      const id = await seedTaskRow({ projectId, originUserId: lead.id, kind: "cataloguing.segmentation", subjectType: "volume", subjectId: v, state: state as any, assigneeId: cat.id, reviewerId, ...(state === "in_review" ? { reviewRequired: true } : {}) });
      await env.DB.prepare("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, 'volume', ?, 'work')").bind(id, v).run();
    };
    await task("in_progress");
    await task("in_review");
    await task("in_review", lead.id);
  });

  it("gives the lead count and the work line's counts", async () => {
    const forLead = await load(lead);
    expect(forLead.people).toMatchObject({ standing: "cataloguer", leadCount: 1 });
    expect(forLead.work).toEqual({ myWork: 0, toReview: 2, board: 3 });
    const forCat = await load(cat);
    expect(forCat.work).toEqual({ myWork: 3, toReview: 0, board: 3 });
  });

  it("gives a volunteer My work alone, and no line with the work system off", async () => {
    const vol = makeUserContext({ id: (await createTestUser()).id, standing: "volunteer" });
    expect((await load(vol)).work).toEqual({ myWork: 0, toReview: null, board: null });
    expect((await load(lead, false)).work).toBeNull();
  });

  it("renders the work line and the days in a state in the interface's language alone", async () => {
    const work = { myWork: 2, toReview: 1, board: 5 };
    const en = await render("en", <><HomeWorkLine work={work} /><DaysInState days={2} /><DaysInState days={0} /></>);
    const es = await render("es", <><HomeWorkLine work={work} /><DaysInState days={2} /><DaysInState days={0} /></>);
    expect(en).toContain("My work");
    expect(en).toContain("2 days in this state");
    expect(en).toContain("Today");
    expect(en).not.toMatch(/días|Hoy|Mi trabajo|hace/);
    expect(es).toContain("Mi trabajo");
    expect(es).toContain("2 días en este estado");
    expect(es).toContain("Hoy");
    expect(es).not.toMatch(/\bdays\b|Today|My work|\bago\b/);
  });
});

// @version v0.12.0
