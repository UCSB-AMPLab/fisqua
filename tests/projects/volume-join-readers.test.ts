/**
 * Tests — readers that know the project ask the join
 *
 * This suite pins the readers that start from a project and ask which
 * volumes it holds: the project's volume list, the cataloguing kanban,
 * the viewer, the workflow endpoint, the assignment pages, the manage
 * page, the overview's describer assignment and the admin projects
 * page. One volume is held by two projects; each reader finds it in
 * either, and a third project of the same workspace, which does not
 * hold it, gets 404 from every project-scoped route.
 *
 * Every value here is a test value.
 *
 * @version v0.10.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedProject, seedVolume, holdVolume, seedMember, seedPage, seedEntry } from "../helpers/project-volumes";
import { tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { getProjectVolumes } from "../../app/lib/volumes.server";
import { getPipelineData } from "../../app/lib/pipeline/pipeline.server";

const db = drizzle(env.DB);

async function buildContext(user: User) {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true }));
  (ctx as any).cloudflare = { env };
  await i18nextMiddleware(
    { request: new Request("http://neogranadina.fisqua.test/"), context: ctx, params: {} } as any,
    async () => new Response(null),
  );
  return ctx;
}

const post = (fields: Record<string, string>) =>
  new Request("http://neogranadina.fisqua.test/", {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });
const get = () => new Request("http://neogranadina.fisqua.test/");

async function statusOf(fn: () => Promise<unknown>): Promise<number> {
  try {
    const result = await fn();
    return result instanceof Response ? result.status : 200;
  } catch (err) {
    if (err instanceof Response) return err.status;
    throw err;
  }
}

describe("readers that know the project", () => {
  let lead: string, member: string, pA: string, pB: string, pC: string, v: string, entry: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    lead = (await createTestUser({ name: "Lead" })).id;
    member = (await createTestUser({ name: "Member" })).id;
    pA = await seedProject(lead);
    pB = await seedProject(lead);
    pC = await seedProject(lead);
    v = await seedVolume({ projectId: pA, status: "in_progress" });
    await holdVolume(pA, v, 10);
    await holdVolume(pB, v, 20);
    await seedPage(v, 1);
    entry = await seedEntry(v, 0, "in_progress");
    for (const p of [pA, pB, pC]) await seedMember(p, lead, "lead");
    await seedMember(pB, member, "cataloguer");
  });

  it("getProjectVolumes lists a shared volume in both projects", async () => {
    expect((await getProjectVolumes(db, pA)).map((x) => x.id)).toEqual([v]);
    expect((await getProjectVolumes(db, pB)).map((x) => x.id)).toEqual([v]);
    expect(await getProjectVolumes(db, pC)).toEqual([]);
  });

  it("the kanban of the second project shows the shared volume and its entries under that project", async () => {
    const cols = await getPipelineData(db as any, T, pB);
    const items = cols.flatMap((c) => c.items);
    expect(items.filter((i) => i.type === "volume")).toEqual([expect.objectContaining({ id: v, projectId: pB })]);
    expect(items.filter((i) => i.type === "entry")).toEqual([expect.objectContaining({ id: entry, projectId: pB })]);
    expect((await getPipelineData(db as any, T, pC)).flatMap((c) => c.items)).toEqual([]);
  });

  it("a member of the second project can open the shared volume in the viewer", async () => {
    const { loader } = await import("../../app/routes/_auth.viewer.$projectId.$volumeId");
    const ctx = await buildContext(makeUserContext({ id: member }));
    const data = (await loader({ request: get(), context: ctx, params: { projectId: pB, volumeId: v } } as any)) as any;
    expect(data.volume.id).toBe(v);
  });

  it("the viewer, workflow, assignments, manage and overview routes are 404 for a volume the project does not hold", async () => {
    const ctx = await buildContext(makeUserContext({ id: lead }));
    const viewer = await import("../../app/routes/_auth.viewer.$projectId.$volumeId");
    const workflow = await import("../../app/routes/api.workflow");
    const assignments = await import("../../app/routes/_auth.projects.$id.assignments");
    const describe_ = await import("../../app/routes/_auth.projects.$id.assignments.description.$volumeId");
    const manage = await import("../../app/routes/_auth.projects.$id.volumes.$volumeId.manage");
    const overview = await import("../../app/routes/_auth.projects.$id.overview");
    const calls: Array<[string, () => Promise<unknown>]> = [
      ["viewer", () => viewer.loader({ request: get(), context: ctx, params: { projectId: pC, volumeId: v } } as any)],
      ["workflow", () => workflow.action({ request: post({ volumeId: v, projectId: pC, targetStatus: "segmented" }), context: ctx, params: {} } as any)],
      ["assignments promote", () => assignments.action({ request: post({ _action: "promote", volumeId: v }), context: ctx, params: { id: pC } } as any)],
      ["describe loader", () => describe_.loader({ request: get(), context: ctx, params: { id: pC, volumeId: v } } as any)],
      ["manage loader", () => manage.loader({ request: get(), context: ctx, params: { id: pC, volumeId: v } } as any)],
      ["manage action", () => manage.action({ request: post({ _action: "updateMetadata", name: "X", referenceCode: "Y" }), context: ctx, params: { id: pC, volumeId: v } } as any)],
      ["overview", () => overview.action({ request: post({ intent: "assignDescriber", entryId: entry, describerId: lead }), context: ctx, params: { id: pC } } as any)],
    ];
    const statuses: Record<string, number> = {};
    for (const [name, call] of calls) statuses[name] = await statusOf(call);
    expect(statuses).toEqual(Object.fromEntries(calls.map(([name]) => [name, 404])));
  });

  it("the same routes answer for the second project", async () => {
    const ctx = await buildContext(makeUserContext({ id: lead }));
    const manage = await import("../../app/routes/_auth.projects.$id.volumes.$volumeId.manage");
    const describe_ = await import("../../app/routes/_auth.projects.$id.assignments.description.$volumeId");
    expect(await statusOf(() => manage.loader({ request: get(), context: ctx, params: { id: pB, volumeId: v } } as any))).toBe(200);
    expect(await statusOf(() => describe_.loader({ request: get(), context: ctx, params: { id: pB, volumeId: v } } as any))).toBe(200);
  });

  it("the admin projects page counts a shared volume in each project that holds it", async () => {
    const { loader } = await import("../../app/routes/_auth.admin.cataloguing.projects");
    const ctx = await buildContext(makeUserContext({ id: lead, isAdmin: true }));
    const data = (await loader({ request: get(), context: ctx, params: {} } as any)) as any;
    const byId = Object.fromEntries(data.projects.map((p: any) => [p.id, p.volumeCount]));
    expect(byId).toEqual({ [pA]: 1, [pB]: 1, [pC]: 0 });
  });
});

// @version v0.10.0
