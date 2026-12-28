/**
 * Tests — a project's Pendientes and the new-task dialog
 *
 * This suite pins the backlog page of a project (`/projects/:id/pendientes`):
 * who may open it (whoever may assign the project's work: its Lead, a
 * workspace admin, the cataloguing area's admin; and, to take a task, a
 * member who may take work; a volunteer, a member with no standing and
 * anyone outside the project get 403);
 * that it lists the project's unassigned tasks only, with a count of the
 * project's other open tasks the person sees on the board, for the line to it; that the dialog
 * files one task per entry chosen and skips, and counts, the entries
 * that already have an open task without stopping; that it prepares the
 * entries of an approved volume for description and files them in one
 * action; that it files one description creation task over the
 * approved entries chosen; that "Assign" on a selection gives each task to the person and
 * counts the rows it could not; that the reviewer picker offers the
 * Reviewer standing and the project's Lead; and that the former
 * Assignments address redirects here.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { holdVolume, seedEntry, seedMember, seedProject, seedVolume } from "../helpers/project-volumes";
import { giveTask } from "../helpers/task-envelope";
import { approvedEntries } from "../helpers/promotion";
import { tenantContext, userContext, type User } from "../../app/context";
import { recordingD1 } from "../helpers/recording-d1";
import { inParts, REQUEST_PART } from "../../app/lib/tasks/cards";
import { i18nextMiddleware } from "../../app/middleware/i18next";

const tenant = () => makeTenantContext({ id: T, workSystemEnabled: true });
const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();

async function ctxFor(user: User) {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, tenant());
  (ctx as any).cloudflare = { env };
  await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any, async () => new Response(null));
  return ctx;
}

async function load(user: User, projectId: string, search = "") {
  const page = await import("../../app/routes/_auth.projects.$id.pendientes");
  const ctx = await ctxFor(user);
  return page.loader({ request: new Request(`http://neogranadina.fisqua.test/projects/${projectId}/pendientes${search}`), context: ctx, params: { id: projectId } } as any) as Promise<any>;
}

async function act(user: User, projectId: string, fields: Array<[string, string]>, d1?: D1Database) {
  const page = await import("../../app/routes/_auth.projects.$id.pendientes");
  const ctx = await ctxFor(user);
  if (d1) (ctx as any).cloudflare = { env: { ...env, DB: d1 } };
  const body = new FormData();
  for (const [k, v] of fields) body.append(k, v);
  let res: Response;
  try {
    res = (await page.action({
      request: new Request(`http://neogranadina.fisqua.test/projects/${projectId}/pendientes`, { method: "POST", body }),
      context: ctx,
      params: { id: projectId },
    } as any)) as Response;
  } catch (e) {
    if (e instanceof Response) return { status: e.status, body: null as any };
    throw e;
  }
  return { status: res.status, body: (await res.json()) as any };
}

async function status(p: Promise<unknown>): Promise<number> {
  try {
    await p;
    return 200;
  } catch (e) {
    if (e instanceof Response) return e.status;
    throw e;
  }
}

const tasksOn = async (subjectId: string) =>
  (await env.DB.prepare("SELECT state, assignee_id, reviewer_id FROM tasks WHERE subject_id = ?").bind(subjectId).all<{ state: string; assignee_id: string | null; reviewer_id: string | null }>()).results;

describe("a project's Pendientes", () => {
  let lead: User, cat: User, rev: User, collabAdmin: User, projectId: string;
  let volSeg: string, volApproved: string, volDescribing: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const u = async (standing: User["standing"], over: Partial<User> = {}) => {
      const row = await createTestUser({ name: `${standing}-${crypto.randomUUID().slice(0, 4)}` });
      return makeUserContext({ id: row.id, email: row.email, name: row.name, standing, ...over });
    };
    lead = await u("cataloguer");
    cat = await u("cataloguer");
    rev = await u("reviewer");
    collabAdmin = await u("cataloguer", { isCollabAdmin: true });
    projectId = await seedProject(lead.id);
    await seedMember(projectId, lead.id, "lead", "cataloguer");
    await seedMember(projectId, cat.id, "cataloguer");
    await seedMember(projectId, rev.id, "reviewer");
    volSeg = await seedVolume({ projectId, status: "unstarted", referenceCode: "co-test-001" });
    volApproved = await seedVolume({ projectId, status: "approved", referenceCode: "co-test-002" });
    volDescribing = await seedVolume({ projectId, status: "approved", referenceCode: "co-test-003" });
    for (const v of [volSeg, volApproved, volDescribing]) await holdVolume(projectId, v, 1);
  });

  it("opens for whoever may assign the project's work, and refuses anyone else", async () => {
    expect(await status(load(lead, projectId))).toBe(200);
    expect(await status(load(collabAdmin, projectId))).toBe(200);
    expect(await status(load(makeUserContext({ ...cat, isAdmin: true }), projectId))).toBe(200);
    // A member who may take work opens it to take, not to assign.
    expect((await load(cat, projectId)).mayAssign).toBe(false);
    expect((await load(lead, projectId)).mayAssign).toBe(true);
    expect((await act(cat, projectId, [["_action", "create"], ["kind", "cataloguing.segmentation"], ["volumeId", volSeg]])).status).toBe(403);
    const vol = makeUserContext({ id: (await createTestUser()).id, standing: "volunteer" });
    await seedMember(projectId, vol.id, "member", "volunteer");
    expect(await status(load(vol, projectId))).toBe(403);
    const outsider = makeUserContext({ id: (await createTestUser()).id, standing: "cataloguer" });
    expect(await status(load(outsider, projectId))).toBe(403);
  });

  it("the project layout admits whoever may assign the project's work, member or not", async () => {
    const layout = await import("../../app/routes/_auth.projects.$id");
    const run = async (u: User) => status(layout.loader({ request: new Request("http://neogranadina.fisqua.test/"), context: await ctxFor(u), params: { id: projectId } } as any));
    expect(await run(collabAdmin)).toBe(200);
    const data = (await layout.loader({ request: new Request("http://neogranadina.fisqua.test/"), context: await ctxFor(collabAdmin), params: { id: projectId } } as any)) as any;
    expect(data.mayAssign).toBe(true);
    expect(await run(makeUserContext({ id: (await createTestUser()).id, standing: "cataloguer" }))).toBe(403);
  });

  it("counts on the board only the tasks the person sees there", async () => {
    const other = await seedVolume({ projectId, status: "unstarted", referenceCode: "co-test-004" });
    await holdVolume(projectId, other, 1);
    const queries = makeUserContext({ id: (await createTestUser()).id, standing: "cataloguer", isRecordsAdmin: true });
    await giveTask("cataloguing.segmentation", projectId, { type: "volume", id: volSeg }, { userId: cat.id });
    await giveTask("cataloguing.segmentation", projectId, { type: "volume", id: other }, { userId: queries.id });
    expect((await load(lead, projectId)).onBoard).toBe(2);
    expect((await load(collabAdmin, projectId)).onBoard).toBe(2);
    // May assign the project's queries, and belongs to no project: the board gives them their own task alone.
    const page = await load(queries, projectId);
    expect(page.mayAssign).toBe(true);
    expect(page.onBoard).toBe(1);
  });

  it("lets a member who may take work take a backlog task, and nothing else", async () => {
    await act(lead, projectId, [["_action", "create"], ["kind", "cataloguing.segmentation"], ["volumeId", volSeg]]);
    const id = (await env.DB.prepare("SELECT id FROM tasks WHERE subject_id = ?").bind(volSeg).first<{ id: string }>())!.id;
    expect((await act(cat, projectId, [["_action", "assign"], ["taskId", id], ["assigneeId", cat.id]])).status).toBe(403);
    const out = await act(cat, projectId, [["_action", "take"], ["taskId", id]]);
    expect(out.body).toMatchObject({ ok: true });
    expect(await tasksOn(volSeg)).toEqual([{ state: "assigned", assignee_id: cat.id, reviewer_id: null }]);
    expect((await act(rev, projectId, [["_action", "take"], ["taskId", id]])).status).toBe(409);
  });

  it("lists the project's unassigned tasks only, and counts the rest for the board line", async () => {
    const seg = await act(lead, projectId, [["_action", "create"], ["kind", "cataloguing.segmentation"], ["volumeId", volSeg]]);
    expect(seg.body).toMatchObject({ ok: true, filed: 1, skipped: 0 });
    const e1 = await seedEntry(volDescribing, 0, "unassigned");
    await giveTask("cataloguing.description", projectId, { type: "entry", id: e1 }, { userId: cat.id });
    const data = await load(lead, projectId);
    expect(data.backlog.map((c: any) => c.task.subjectId)).toEqual([volSeg]);
    expect(data.backlog[0].kindLabelKey).toBe("work:kind.cataloguing.segmentation");
    expect(data.onBoard).toBe(1);
  });

  it("files one task per entry chosen, skipping those that already have an open task", async () => {
    const e = [await seedEntry(volDescribing, 0, "unassigned"), await seedEntry(volDescribing, 1, "unassigned"), await seedEntry(volDescribing, 2, "unassigned")];
    await giveTask("cataloguing.description", projectId, { type: "entry", id: e[2] }, { userId: cat.id });
    const out = await act(lead, projectId, [
      ["_action", "create"],
      ["kind", "cataloguing.description"],
      ["volumeId", volDescribing],
      ...e.map((id): [string, string] => ["entryId", id]),
      ["reviewerId", lead.id],
    ]);
    expect(out.body).toMatchObject({ ok: true, filed: 2, skipped: 1 });
    expect(await tasksOn(e[0])).toEqual([{ state: "backlog", assignee_id: null, reviewer_id: lead.id }]);
    expect((await tasksOn(e[2])).map((t) => t.assignee_id)).toEqual([cat.id]);
  });

  it("files a part of fifty entries in a few reads, not a few per entry, and takes no more than fifty", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 51; i++) ids.push(await seedEntry(volDescribing, i, "unassigned"));
    await giveTask("cataloguing.description", projectId, { type: "entry", id: ids[0] }, { userId: cat.id });
    const tooMany = await act(lead, projectId, [["_action", "create"], ["kind", "cataloguing.description"], ["volumeId", volDescribing], ...ids.map((id): [string, string] => ["entryId", id])]);
    expect(tooMany.status).toBe(400);
    expect(tooMany.body).toMatchObject({ ok: false, reason: "too_many" });
    const rec = recordingD1();
    const out = await act(lead, projectId, [["_action", "create"], ["kind", "cataloguing.description"], ["volumeId", volDescribing], ...ids.slice(0, 50).map((id): [string, string] => ["entryId", id])], rec.db);
    expect(out.body).toMatchObject({ ok: true, filed: 49, skipped: 1 });
    expect(rec.statements.length).toBeLessThanOrEqual(20);
    expect(rec.statements.filter((s) => s.sql === "BATCH")).toHaveLength(1);
  });

  it("files and assigns in one go when a person is chosen", async () => {
    const out = await act(lead, projectId, [["_action", "create"], ["kind", "cataloguing.segmentation"], ["volumeId", volSeg], ["assigneeId", cat.id], ["reviewerId", rev.id]]);
    expect(out.body).toMatchObject({ ok: true, filed: 1, skipped: 0 });
    expect(await tasksOn(volSeg)).toEqual([{ state: "assigned", assignee_id: cat.id, reviewer_id: rev.id }]);
  });

  it("prepares the entries of an approved volume for description, then files them", async () => {
    const e = [await seedEntry(volApproved, 0, "unassigned"), await seedEntry(volApproved, 1, "unassigned")];
    await run("UPDATE entries SET description_status = NULL WHERE volume_id = ?", volApproved);
    const withoutPrep = await act(lead, projectId, [["_action", "create"], ["kind", "cataloguing.description"], ["volumeId", volApproved], ...e.map((id): [string, string] => ["entryId", id])]);
    expect(withoutPrep.body).toMatchObject({ ok: true, filed: 0, skipped: 2 });
    const out = await act(lead, projectId, [
      ["_action", "create"],
      ["kind", "cataloguing.description"],
      ["volumeId", volApproved],
      ["prepare", "1"],
      ...e.map((id): [string, string] => ["entryId", id]),
    ]);
    expect(out.body).toMatchObject({ ok: true, filed: 2, skipped: 0, prepared: true });
    const statuses = (await env.DB.prepare("SELECT description_status FROM entries WHERE volume_id = ?").bind(volApproved).all<{ description_status: string }>()).results;
    expect(statuses.every((s) => s.description_status === "unassigned")).toBe(true);
  });

  it("the dialog lists a volume's entries, marking those not yet prepared and those with an open task", async () => {
    const e = [await seedEntry(volApproved, 0, "unassigned"), await seedEntry(volApproved, 1, "unassigned")];
    await run("UPDATE entries SET description_status = NULL WHERE id = ?", e[0]);
    await giveTask("cataloguing.description", projectId, { type: "entry", id: e[1] }, { userId: cat.id });
    const data = await load(lead, projectId, `?entriesOf=${volApproved}`);
    expect(data.entries.map((x: any) => [x.id, x.prepared, x.openTask])).toEqual([
      [e[0], false, false],
      [e[1], true, true],
    ]);
  });

  it("assigns a selection, counting the rows it could not", async () => {
    const e = [await seedEntry(volDescribing, 0, "unassigned"), await seedEntry(volDescribing, 1, "unassigned")];
    await act(lead, projectId, [["_action", "create"], ["kind", "cataloguing.description"], ["volumeId", volDescribing], ...e.map((id): [string, string] => ["entryId", id])]);
    const ids = (await env.DB.prepare("SELECT id FROM tasks WHERE state = 'backlog' ORDER BY subject_id").all<{ id: string }>()).results.map((r) => r.id);
    // One of them is taken by someone else first.
    await run("UPDATE tasks SET state = 'assigned', assignee_id = ?, assigned_by = ?, assigned_at = 1, write_id = 'other' WHERE id = ?", rev.id, rev.id, ids[0]);
    const out = await act(lead, projectId, [["_action", "assign"], ...ids.map((id): [string, string] => ["taskId", id]), ["assigneeId", cat.id], ["reviewerId", lead.id]]);
    expect(out.body).toMatchObject({ ok: true, assigned: 1, skipped: 1 });
    const after = (await env.DB.prepare("SELECT assignee_id, reviewer_id FROM tasks WHERE id = ?").bind(ids[1]).first<{ assignee_id: string; reviewer_id: string }>())!;
    expect(after).toEqual({ assignee_id: cat.id, reviewer_id: lead.id });
  });

  it("splits a selection into parts the server takes, which refuses a longer one", async () => {
    const ids = Array.from({ length: 201 }, (_, i) => `t${i}`);
    expect(inParts(ids).map((p) => p.length)).toEqual([50, 50, 50, 50, 1]);
    expect(REQUEST_PART).toBeLessThanOrEqual(200);
    const tooMany = await act(lead, projectId, [["_action", "assign"], ...ids.slice(0, 51).map((id): [string, string] => ["taskId", id]), ["assigneeId", cat.id]]);
    expect(tooMany.body).toMatchObject({ ok: false, reason: "too_many" });
  });

  it("offers the Reviewer standing and the project's Lead as reviewers", async () => {
    const data = await load(lead, projectId);
    expect(data.reviewers.map((p: any) => p.id).sort()).toEqual([lead.id, rev.id].sort());
    expect(data.reviewers.find((p: any) => p.id === lead.id).lead).toBe(true);
    expect(data.assignees.map((p: any) => p.id).sort()).toEqual([lead.id, cat.id, rev.id].sort());
  });

  it("redirects the former Assignments address here", async () => {
    const page = await import("../../app/routes/_auth.projects.$id.assignments");
    const ctx = await ctxFor(lead);
    let thrown: unknown;
    try {
      await page.loader({ request: new Request(`http://neogranadina.fisqua.test/projects/${projectId}/assignments`), context: ctx, params: { id: projectId } } as any);
    } catch (e) {
      thrown = e;
    }
    expect(thrown).toBeInstanceOf(Response);
    expect((thrown as Response).headers.get("Location")).toBe(`/projects/${projectId}/pendientes`);
  });

  it("files one description creation task over the approved entries chosen, never one per entry", async () => {
    const ids = await approvedEntries(volApproved, 3);
    const list = await load(lead, projectId, `?entriesOf=${volApproved}`);
    expect(list.entries.filter((e: any) => e.approved).map((e: any) => e.id)).toEqual(ids);
    const out = await act(lead, projectId, [
      ["_action", "create"],
      ["kind", "cataloguing.promotion"],
      ["volumeId", volApproved],
      ["assigneeId", cat.id],
      ...ids.map((id): [string, string] => ["entryId", id]),
    ]);
    expect(out).toEqual({ status: 200, body: { ok: true, filed: 1, skipped: 0, prepared: false } });
    expect(await tasksOn(volApproved)).toEqual([{ state: "assigned", assignee_id: cat.id, reviewer_id: null }]);
    const again = await load(lead, projectId, `?entriesOf=${volApproved}`);
    expect(again.entries.filter((e: any) => e.openCreation).map((e: any) => e.id)).toEqual(ids);
    // An entry an open task covers is not filed again.
    expect((await act(lead, projectId, [["_action", "create"], ["kind", "cataloguing.promotion"], ["volumeId", volApproved], ["entryId", ids[0]]])).body).toMatchObject({
      ok: false,
      reason: "subject_state",
    });
    const page = await load(lead, projectId);
    expect(page.volumes.find((v: any) => v.id === volApproved).approvedEntries).toBe(3);
  });
});

// @version v0.12.0
