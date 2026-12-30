/**
 * Tests — the work board
 *
 * This suite pins the work board (`/tablero`): five columns for the
 * open states, in their order, each card in its state's column; done
 * and withdrawn tasks only with "Show closed tasks", most recently
 * closed first; the filters by project, kind and person; the workspace
 * filter hidden for someone who reaches one workspace with the work
 * system and shown for someone who reaches two; a card of another
 * workspace linking to that workspace's address; a card of this
 * workspace without a link when its page refuses the reader; and a
 * volunteer refused with 403.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { holdVolume, seedEntry, seedMember, seedProject, seedVolume } from "../helpers/project-volumes";
import { seedTaskRow } from "../helpers/task-envelope";
import { grantContext, impersonationContext, tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";

const MEMBER_ID = "55555555-5555-4555-8555-555555555555";
const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();

async function load(user: User, search = "") {
  const page = await import("../../app/routes/_auth.tablero");
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true }));
  ctx.set(grantContext, null);
  ctx.set(impersonationContext, null);
  (ctx as any).cloudflare = { env };
  await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any, async () => new Response(null));
  try {
    return { status: 200, data: (await page.loader({ request: new Request(`https://neogranadina.fisqua.test/tablero${search}`), context: ctx, params: {} } as any)) as any };
  } catch (e) {
    if (e instanceof Response) return { status: e.status, data: null };
    throw e;
  }
}

async function segTask(projectId: string, state: string, over: Record<string, unknown> = {}) {
  const volumeId = await seedVolume({ projectId, tenantId: (over.tenantId as string) ?? T });
  const extra: Record<string, unknown> = {};
  if (state === "sent_back") Object.assign(extra, { reviewOutcome: "sent_back", reviewRequired: true });
  if (state === "in_review") Object.assign(extra, { reviewRequired: true });
  if (state === "done") Object.assign(extra, { reviewRequired: false, closedAt: (over.closedAt as number) ?? Date.now() });
  if (state === "withdrawn") Object.assign(extra, { closedAt: (over.closedAt as number) ?? Date.now() });
  const id = await seedTaskRow({
    projectId,
    originUserId: over.originUserId as string,
    kind: "cataloguing.segmentation",
    subjectType: "volume",
    subjectId: volumeId,
    state: state as any,
    ...(state === "backlog" ? {} : { assigneeId: (over.assigneeId as string) ?? (over.originUserId as string) }),
    ...extra,
    ...over,
  });
  await run("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, 'volume', ?, 'work')", id, volumeId);
  return id;
}

describe("the work board", () => {
  let admin: User, lead: User, projectId: string;
  const ids: Record<string, string> = {};

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const leadRow = await createTestUser({ name: "Lead" });
    lead = makeUserContext({ id: leadRow.id, email: leadRow.email, standing: "cataloguer" });
    admin = makeUserContext({ id: (await createTestUser({ name: "Admin" })).id, isAdmin: true, standing: "reviewer" });
    projectId = await seedProject(lead.id);
    await seedMember(projectId, lead.id, "lead", "cataloguer");
    for (const s of ["backlog", "assigned", "in_progress", "in_review", "sent_back"]) ids[s] = await segTask(projectId, s, { originUserId: lead.id });
    ids.done = await segTask(projectId, "done", { originUserId: lead.id, closedAt: 2 });
    ids.withdrawn = await segTask(projectId, "withdrawn", { originUserId: lead.id, closedAt: 1 });
  });

  it("shows the five open states in order, each task in its column", async () => {
    const { data } = await load(lead);
    expect(data.columns.map((c: any) => c.state)).toEqual(["backlog", "assigned", "in_progress", "in_review", "sent_back"]);
    for (const c of data.columns) expect(c.cards.map((x: any) => x.task.id)).toEqual([ids[c.state]]);
    expect(data.closed).toBeNull();
  });

  it("adds done and withdrawn tasks behind the switch, most recently closed first", async () => {
    const { data } = await load(lead, "?closed=1");
    expect(data.closed.cards.map((x: any) => x.task.id)).toEqual([ids.done, ids.withdrawn]);
  });

  it("filters by project, kind and person", async () => {
    const other = await seedProject(lead.id);
    await seedMember(other, lead.id, "lead", "cataloguer");
    const elsewhere = await segTask(other, "assigned", { originUserId: lead.id });
    const byProject = (await load(lead, `?project=${other}`)).data;
    expect(byProject.columns.flatMap((c: any) => c.cards.map((x: any) => x.task.id))).toEqual([elsewhere]);
    const byKind = (await load(lead, "?kind=cataloguing.description")).data;
    expect(byKind.columns.flatMap((c: any) => c.cards)).toEqual([]);
    const byPerson = (await load(admin, `?person=${lead.id}`)).data;
    expect(byPerson.columns.find((c: any) => c.state === "backlog").cards).toEqual([]);
    expect(byPerson.options.projects.map((p: any) => p.id).sort()).toEqual([projectId, other].sort());
  });

  it("hides the workspace filter with one workspace and shows it with two, linking each card to its own workspace", async () => {
    expect((await load(lead)).data.workspaces).toBeNull();
    await run(
      "INSERT INTO tenants (id, slug, name, kind, descriptive_standard, status, crowdsourcing_enabled, vocabulary_hub_enabled, publish_pipeline_enabled, multi_repository_enabled, federation_id, created_at, updated_at) VALUES (?, 'member', 'Member Workspace', 'tenant', 'isadg', 'active', 1, 0, 0, 0, ?, 1, 1)",
      MEMBER_ID, DEFAULT_TEST_FEDERATION_ID,
    );
    const holderRow = await createTestUser({ tenantId: SECOND_TEST_TENANT_ID, name: "Holder" });
    await run("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, ?, 'staff', 1)", crypto.randomUUID(), holderRow.id, DEFAULT_TEST_FEDERATION_ID);
    const memberProject = await seedProject(holderRow.id, MEMBER_ID);
    await seedMember(memberProject, holderRow.id, "member");
    const there = await segTask(memberProject, "in_progress", { originUserId: holderRow.id, tenantId: MEMBER_ID });
    const holder = makeUserContext({ id: holderRow.id, tenantId: SECOND_TEST_TENANT_ID, standing: "cataloguer", worksInEveryArea: true });
    const { data } = await load(holder);
    expect(data.workspaces.map((w: any) => w.name)).toEqual(["Member Workspace", "Neogranadina"]);
    const card = data.columns.find((c: any) => c.state === "in_progress").cards.find((x: any) => x.task.id === there);
    // Built on the configured host suffix (the test configuration gives .fisqua.org).
    expect(card.href).toMatch(new RegExp(`^https://member\\.fisqua\\.org/projects/${memberProject}/volumes/`));
    // An entry there that another person describes opens only to its doer, to its reviewer once it is submitted, and to the project's Lead.
    const volumeId = await seedVolume({ projectId: memberProject, tenantId: MEMBER_ID });
    await holdVolume(memberProject, volumeId, 1, MEMBER_ID);
    const entryId = await seedEntry(volumeId, 0, "in_progress", MEMBER_ID);
    const doer = (await createTestUser({ tenantId: MEMBER_ID, name: "Doer" })).id;
    const entryTask = await seedTaskRow({ tenantId: MEMBER_ID, projectId: memberProject, originUserId: holder.id, kind: "cataloguing.description", subjectType: "entry", subjectId: entryId, state: "in_progress", assigneeId: doer });
    const hrefOf = async (id: string) => (await load(holder)).data.columns.flatMap((c: any) => c.cards).find((x: any) => x.task.id === id).href;
    expect(await hrefOf(entryTask)).toBeNull();
    expect(await hrefOf(there)).not.toBeNull();
    await run("UPDATE tasks SET assignee_id = ? WHERE id = ?", holder.id, entryTask);
    expect(await hrefOf(entryTask)).toMatch(/^https:\/\/member\.fisqua\.org\//);
    // The reviewer's page opens once the entry waits for review.
    await run("UPDATE tasks SET assignee_id = ?, reviewer_id = ? WHERE id = ?", doer, holder.id, entryTask);
    expect(await hrefOf(entryTask)).toBeNull();
    await run("UPDATE tasks SET state = 'in_review', review_required = 1 WHERE id = ?", entryTask);
    await run("UPDATE entries SET description_status = 'described' WHERE id = ?", entryId);
    expect(await hrefOf(entryTask)).not.toBeNull();
    await run("UPDATE tasks SET state = 'withdrawn', closed_at = 1 WHERE id = ?", entryTask);
    // The workspace filter narrows to one workspace.
    const one = (await load(holder, `?workspace=${MEMBER_ID}`)).data;
    expect(one.columns.flatMap((c: any) => c.cards.map((x: any) => x.task.id))).toEqual([there]);
  });

  it("gives a card of this workspace no link when its page refuses the reader", async () => {
    const cards = async () => (await load(lead, "?closed=1")).data;
    const linked = (d: any) => [...d.columns.flatMap((c: any) => c.cards), ...d.closed.cards].filter((c: any) => c.href !== null).map((c: any) => c.task.id);
    expect(linked(await cards()).sort()).toEqual(Object.values(ids).sort());
    // No longer in the project, whose volumes no longer open for them; the tasks they hold are still theirs.
    await run("DELETE FROM project_members WHERE user_id = ?", lead.id);
    const data = await cards();
    expect(linked(data)).toEqual([]);
    expect(data.columns.find((c: any) => c.state === "assigned").cards.map((c: any) => c.task.id)).toEqual([ids.assigned]);
  });

  it("refuses a volunteer", async () => {
    const vol = makeUserContext({ id: (await createTestUser()).id, standing: "volunteer" });
    expect((await load(vol)).status).toBe(403);
  });
});

// @version v0.12.0
