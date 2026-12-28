/**
 * Tests — the volume board
 *
 * This suite drives the loaders of the volume board (`/volumenes`) and
 * of a project's Overview, which shows the same table for the project's
 * volumes. It pins which descriptions are on the board (those a module
 * holds something for, each once, never another workspace's); the stage,
 * warnings and link of each module's cell; the open tasks, only those
 * the reader sees, each linked only when its page opens for them, a
 * query filed before its volume was held among them; that a
 * preservation policy that cannot be read breaks no other cell; the
 * filters; the pages of fifty by reference code;
 * that someone who sees only some projects' tasks sees only the volumes
 * those projects hold; who is refused; and that the number of
 * statements stays the same however many volumes the workspace has.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID as F, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { insertRow, seedReceivedVolumes } from "../helpers/media-pipeline";
import { holdVolume, seedDescription, seedEntry, seedMember, seedProject, seedRepository, seedVolume } from "../helpers/project-volumes";
import { seedTaskRow } from "../helpers/task-envelope";
import { recordingD1 } from "../helpers/recording-d1";
import { grantContext, impersonationContext, tenantContext, userContext, type Tenant, type User } from "../../app/context";

const run = (sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).run();

async function call(page: { loader: (args: any) => Promise<unknown> }, user: User, url: string, params: Record<string, string>, opts: { tenant?: Partial<Tenant>; db?: D1Database } = {}): Promise<{ status: number; data: any }> {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true, digitizationEnabled: true, ...opts.tenant }));
  ctx.set(grantContext, null);
  ctx.set(impersonationContext, null);
  (ctx as any).cloudflare = { env: { ...env, DB: opts.db ?? env.DB } };
  try {
    return { status: 200, data: await page.loader({ request: new Request(`https://neogranadina.fisqua.test${url}`), context: ctx, params }) };
  } catch (e) {
    if (e instanceof Response) return { status: e.status, data: null };
    throw e;
  }
}
const board = async (user: User, search = "", opts = {}) => call((await import("../../app/routes/_auth.volumenes")) as any, user, `/volumenes${search}`, {}, opts);
const overview = async (user: User, id: string, search = "", opts = {}) => call((await import("../../app/routes/_auth.projects.$id.overview")) as any, user, `/projects/${id}/overview${search}`, { id }, opts);
const codes = (data: any) => data.board.rows.map((r: any) => r.code);

let admin: User, member: User;
let repositoryId: string, mine: string, theirs: string;

async function catalogued(projectId: string, referenceCode: string, over: { status?: string; title?: string } = {}) {
  const descriptionId = await seedDescription({ repositoryId, referenceCode });
  if (over.title) await run("UPDATE descriptions SET title = ? WHERE id = ?", over.title, descriptionId);
  const volumeId = await seedVolume({ projectId, referenceCode, descriptionId, status: over.status });
  await holdVolume(projectId, volumeId, 1);
  return { descriptionId, volumeId };
}
async function preserved(descriptionId: string | null, referenceCode: string, over: Record<string, unknown> = {}) {
  const id = crypto.randomUUID();
  await insertRow("preservation_objects", {
    id, federation_id: F, tenant_id: T, ocfl_id: `co-test/${referenceCode}`, reference_code: referenceCode, description_id: descriptionId,
    unit_kind: "tomo", head_version: 1, inventory_sha256: "a".repeat(64), created_at: 1, updated_at: 1, ...over,
  });
  return id;
}
let seq = 0;
async function delivered(referenceCode: string, over: Record<string, unknown> = {}) {
  await insertRow("capture_deliveries", {
    tenant_id: T, id: crypto.randomUUID(), route: "file", scanner_id: null, reference_code: referenceCode, pipeline_volume_id: null,
    body_sha256: "a".repeat(64), state: "refused", problems: "[]", answer_status: 422, answer_body: "{}", records: "[]", openings: 0,
    rejected_records: 0, received_at: 10, superseded_by: null, superseded_at: null, seq: ++seq, write_id: null, ...over,
  });
}
async function openTask(projectId: string, v: { descriptionId: string; volumeId: string }, over: Record<string, unknown> = {}) {
  const id = await seedTaskRow({ projectId, originUserId: admin.id, kind: "cataloguing.segmentation", subjectType: "volume", subjectId: v.volumeId, volumeDescriptionId: v.descriptionId, ...over });
  await run("INSERT INTO task_records (task_id, record_type, record_id, access) VALUES (?, 'volume', ?, 'work')", id, v.volumeId);
  return id;
}

beforeAll(applyMigrations);
beforeEach(async () => {
  await cleanDatabase();
  const a = await createTestUser({ name: "Admin", isAdmin: true });
  admin = makeUserContext({ id: a.id, email: a.email, isAdmin: true, standing: "reviewer" });
  const m = await createTestUser({ name: "Member" });
  member = makeUserContext({ id: m.id, email: m.email, standing: "cataloguer" });
  repositoryId = await seedRepository();
  mine = await seedProject(admin.id);
  theirs = await seedProject(admin.id);
  await seedMember(mine, member.id, "cataloguer");
});

describe("which volumes are on the board", () => {
  it("lists a description once however many modules hold it, by reference code, and no description none holds", async () => {
    const world = await seedReceivedVolumes({ count: 1, codePrefix: "co-b" });
    const [v] = world.volumes;
    await delivered(v.referenceCode);
    await delivered(v.referenceCode, { received_at: 11 });
    await preserved(v.descriptionId, v.referenceCode);
    const volumeId = await seedVolume({ projectId: mine, referenceCode: v.referenceCode, descriptionId: v.descriptionId });
    await holdVolume(mine, volumeId, 1);
    await holdVolume(theirs, volumeId, 2);
    await catalogued(mine, "co-c");
    const onlyDelivered = await seedDescription({ repositoryId, referenceCode: "co-a" });
    await delivered("co-a");
    await seedDescription({ repositoryId, referenceCode: "co-nothing" });
    // Not descriptions of the board: an object with none, one withdrawn, a delivery whose code no description has.
    await preserved(null, "co-loose");
    await preserved(await seedDescription({ repositoryId, referenceCode: "co-withdrawn" }), "co-withdrawn", { state: "withdrawn" });
    await delivered("co-unknown");

    const { data } = await board(admin);
    expect(codes(data)).toEqual(["co-a", v.referenceCode, "co-c"]);
    expect(data.board.rows[0].id).toBe(onlyDelivered);
    expect(data.board).toMatchObject({ total: 3, page: 1 });
  });

  it("never lists another workspace's volumes", async () => {
    await catalogued(mine, "co-mine");
    const other = await seedReceivedVolumes({ count: 2, tenantId: OTHER, codePrefix: "co-other" });
    await delivered(other.volumes[0].referenceCode, { tenant_id: OTHER });
    // A delivery of this workspace whose code only another workspace's description has.
    await delivered(other.volumes[1].referenceCode);
    expect(codes((await board(admin)).data)).toEqual(["co-mine"]);
    expect(codes((await board(admin, "?q=co-other")).data)).toEqual([]);
  });

  it("shows a project member only the volumes their projects hold", async () => {
    await catalogued(mine, "co-mine");
    const shared = await catalogued(theirs, "co-shared");
    await holdVolume(mine, shared.volumeId, 2);
    await catalogued(theirs, "co-theirs");
    await seedReceivedVolumes({ count: 1, codePrefix: "co-uncatalogued" });
    const { data } = await board(member);
    expect(codes(data)).toEqual(["co-mine", "co-shared"]);
    expect(data.board.total).toBe(2);
    expect(data.projects.map((p: any) => p.id)).toEqual([mine]);
    expect(codes((await board(member, `?project=${theirs}`)).data)).toEqual(["co-shared"]);
    expect(codes((await board(member, "?q=theirs")).data)).toEqual([]);
  });
});

describe("a row", () => {
  it("gives each module's stage and warnings, and links to the screens the reader may open", async () => {
    const [v] = (await seedReceivedVolumes({ count: 1, codePrefix: "co-r" })).volumes;
    await run("UPDATE pipeline_volumes SET restricted = 1 WHERE id = ?", v.id);
    await delivered(v.referenceCode);
    const volumeId = await seedVolume({ projectId: mine, referenceCode: v.referenceCode, descriptionId: v.descriptionId, status: "in_progress" });
    await holdVolume(mine, volumeId, 1);
    await run("UPDATE descriptions SET is_published = 1, last_exported_at = 5, updated_at = 6 WHERE id = ?", v.descriptionId);

    const asAdmin = (await board(admin)).data.board.rows[0];
    expect(asAdmin).toMatchObject({
      id: v.descriptionId, title: "Test unit", code: v.referenceCode, href: `/admin/descriptions/${v.descriptionId}`,
      cells: {
        capture: { stage: "refused", warnings: ["failing"], href: "/admin/capture/volumes?state=refused" },
        processing: { stage: "received", warnings: ["restricted"] },
        preservation: { stage: "none", warnings: [], href: null },
        cataloguing: { stage: "segmenting", warnings: [], href: `/projects/${mine}/volumes/${volumeId}` },
        export: { stage: "exported", warnings: ["changed"], href: null },
      },
    });
    const asMember = (await board(member)).data.board.rows[0];
    expect(asMember.href).toBeNull();
    expect(asMember.cells.capture).toEqual({ stage: "refused", warnings: ["failing"], href: null });
    expect(asMember.cells.cataloguing.href).toBe(`/projects/${mine}/volumes/${volumeId}`);
  });

  it("lists the open tasks the reader sees, oldest first, up to a number, and how many more there are", async () => {
    const v = await catalogued(mine, "co-1");
    const ids: string[] = [];
    for (let i = 0; i < 43; i += 1) ids.push(await openTask(mine, v, { createdAt: 100 + i, subjectType: "entry", subjectId: `e-${i}`, kind: "cataloguing.description" }));
    await openTask(mine, v, { state: "withdrawn", closedAt: 1, createdAt: 1 });
    const row = (await board(admin)).data.board.rows[0];
    expect(row.tasks.map((t: any) => t.task.id)).toEqual(ids.slice(0, 40));
    expect(row.moreTasks).toBe(3);
    const none = await catalogued(mine, "co-2");
    expect((await board(admin, "?q=co-2")).data.board.rows[0]).toMatchObject({ id: none.descriptionId, tasks: [], moreTasks: 0 });
  });

  it("links a task only for a reader its page opens for", async () => {
    const v = await catalogued(mine, "co-1");
    const entryId = await seedEntry(v.volumeId, 1);
    const doer = await createTestUser({ name: "Doer" });
    await seedMember(mine, doer.id, "cataloguer");
    const asDoer = makeUserContext({ id: doer.id, email: doer.email, standing: "cataloguer" });
    const area = await createTestUser({ name: "Area admin" });
    const areaAdmin = makeUserContext({ id: area.id, email: area.email, standing: "reviewer", isCollabAdmin: true });
    const lead = await createTestUser({ name: "Lead" });
    await seedMember(mine, lead.id, "lead");
    const asLead = makeUserContext({ id: lead.id, email: lead.email, standing: "cataloguer" });
    await openTask(mine, v, { createdAt: 1, assigneeId: doer.id });
    await openTask(mine, v, { createdAt: 2, kind: "cataloguing.description", subjectType: "entry", subjectId: entryId, assigneeId: doer.id });
    await openTask(mine, v, { createdAt: 3, kind: "cataloguing.promotion", assigneeId: doer.id });
    const reading = await openTask(mine, v, { createdAt: 4, kind: "records.reading", subjectType: "description", subjectId: v.descriptionId });
    const linked = async (user: User) => (await board(user)).data.board.rows[0].tasks.map((t: any) => t.href !== null);
    // The query's payload cannot be read, so its page is a 404 for everyone.
    expect(await linked(admin)).toEqual([true, true, true, false]);
    expect(await linked(asLead)).toEqual([true, true, true, false]);
    expect(await linked(asDoer)).toEqual([true, true, true, false]);
    // Another cataloguer of the project opens the viewer, and neither the entry nor the creation of descriptions.
    expect(await linked(member)).toEqual([true, false, false, false]);
    // The cataloguing area's admin belongs to no project, and works in the creation of descriptions.
    expect(await linked(areaAdmin)).toEqual([false, false, true, false]);

    const target = { recordType: "description", id: v.descriptionId, referenceCode: "co-1", field: "title", passage: "Test", currentValue: "Test description" };
    await insertRow("query_tasks", {
      task_id: reading, tenant_id: T, query_kind: "reading", area: "records", created_at: 1,
      payload: JSON.stringify({ targets: [target], evidence: {}, filerReading: "Text", recommendation: { ruling: "keep-uncertain", text: "Test", note: "Either." } }),
    });
    expect((await linked(member))[3]).toBe(true);
  });

  it("lists a query filed before any module held its volume, once one does, under the nearest one held", async () => {
    const volume = await seedDescription({ repositoryId, referenceCode: "co-v" });
    const file = await seedDescription({ repositoryId, referenceCode: "co-v-1" });
    const item = await seedDescription({ repositoryId, referenceCode: "co-v-1-1" });
    await run("UPDATE descriptions SET parent_id = ? WHERE id = ?", volume, file);
    await run("UPDATE descriptions SET parent_id = ? WHERE id = ?", file, item);
    const query = (projectId: string, over: Record<string, unknown> = {}) =>
      seedTaskRow({ projectId, originUserId: admin.id, kind: "records.reading", subjectType: "description", subjectId: item, volumeDescriptionId: null, ...over } as any);
    const mineId = await query(mine);
    await query(theirs);
    await query(mine, { state: "withdrawn", closedAt: 1 });
    expect((await board(admin, "?tasks=1")).data.board.rows).toEqual([]);

    await delivered("co-v");
    await catalogued(mine, "co-w");
    const { data } = await board(admin, "?tasks=1");
    expect(codes(data)).toEqual(["co-v"]);
    expect(data.board.rows[0].tasks.map((c: any) => c.task.kind)).toEqual(["records.reading", "records.reading"]);

    // A nearer description held later takes it, and a member sees only their own project's.
    const volumeId = await seedVolume({ projectId: mine, referenceCode: "co-v-1", descriptionId: file });
    await holdVolume(mine, volumeId, 1);
    expect(codes((await board(admin, "?tasks=1")).data)).toEqual(["co-v-1"]);
    const seen = (await board(member)).data.board.rows.find((r: any) => r.code === "co-v-1");
    expect(seen.tasks.map((c: any) => c.task.id)).toEqual([mineId]);
  });

  it("looks for those queries among the open tasks of the workspace, never through every subject", async () => {
    const recorded = recordingD1();
    await board(admin, "", { db: recorded.db });
    const reads = recorded.statements.filter((s) => s.sql.includes("loose("));
    expect(reads).toHaveLength(1);
    const plan = (await env.DB.prepare(`EXPLAIN QUERY PLAN ${reads[0].sql}`).bind(...Array(reads[0].binds).fill(null)).all<{ detail: string }>()).results.map((p) => p.detail);
    expect(plan.filter((d) => /^(SEARCH|SCAN) tasks/.test(d))).toEqual([expect.stringContaining("tasks_board_idx (tenant_id=? AND state=? AND kind=?)")]);
  });

  it("agrees with the pages the tasks lead to", async () => {
    const v = await catalogued(mine, "co-1");
    const entryId = await seedEntry(v.volumeId, 1);
    await run("UPDATE descriptions SET title = 'T' WHERE id = ?", v.descriptionId);
    const reviewer = await createTestUser({ name: "Reviewer" });
    await seedMember(mine, reviewer.id, "cataloguer");
    const asReviewer = makeUserContext({ id: reviewer.id, email: reviewer.email, standing: "reviewer" });
    const noStanding = { ...asReviewer, standing: null };
    const doer = await createTestUser({ name: "Doer" });
    await openTask(mine, v, { createdAt: 1, kind: "cataloguing.description", subjectType: "entry", subjectId: entryId, assigneeId: doer.id, state: "in_review", reviewRequired: true });
    await openTask(mine, v, { createdAt: 2, kind: "cataloguing.promotion", assigneeId: doer.id, state: "in_review", reviewRequired: true });
    const { requireEntryEditorAccess } = await import("../../app/lib/entry-editor-access.server");
    const { loadPromotionTask } = await import("../../app/lib/promote/page.server");
    for (const user of [admin, member, asReviewer, noStanding]) {
      const [entry, promotion] = (await board(user)).data.board.rows[0].tasks;
      const ctx = new RouterContextProvider();
      ctx.set(userContext, user);
      ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true }));
      ctx.set(grantContext, null);
      (ctx as any).cloudflare = { env };
      const opens = async (page: Promise<unknown>) => page.then(() => true, (e) => { if (e instanceof Response) return false; throw e; });
      expect([entry.href !== null, promotion.href !== null]).toEqual([
        await opens(requireEntryEditorAccess(drizzle(env.DB), ctx, { projectId: mine, entryId })),
        await opens(loadPromotionTask(ctx as any, promotion.task.id)),
      ]);
    }
  });

  it("still gives the other modules' stages when the federation's preservation policy cannot be read", async () => {
    const v = await catalogued(mine, "co-1");
    await catalogued(mine, "co-2");
    await preserved(v.descriptionId, "co-1");
    await run("UPDATE federations SET preservation_policy = '{}' WHERE id = ?", F);
    for (const { status, data } of [await board(admin), await overview(admin, mine)]) {
      expect(status).toBe(200);
      expect(data.board.rows.map((r: any) => [r.code, r.cells.preservation.stage, r.cells.preservation.warnings, r.cells.cataloguing.stage])).toEqual([
        ["co-1", "unknown", [], "unstarted"],
        ["co-2", "none", [], "unstarted"],
      ]);
    }
  });
});

describe("filters and pages", () => {
  it("filters by text in the title or the code, project, module and open tasks", async () => {
    const one = await catalogued(mine, "co-1", { title: "Notaría Primera 100%" });
    await catalogued(theirs, "co-2", { title: "Libro de cuentas" });
    const [v] = (await seedReceivedVolumes({ count: 1, codePrefix: "co-3" })).volumes;
    await delivered(v.referenceCode);
    await openTask(mine, one);
    const list = async (search: string) => codes((await board(admin, search)).data);
    expect(await list("?q=notaria+PRIMERA")).toEqual(["co-1"]);
    expect(await list("?q=0%25")).toEqual(["co-1"]);
    expect(await list("?q=CO-2")).toEqual(["co-2"]);
    expect(await list(`?q=${"x".repeat(300)}`)).toEqual([]);
    expect(await list(`?project=${theirs}`)).toEqual(["co-2"]);
    expect(await list("?held=cataloguing")).toEqual(["co-1", "co-2"]);
    expect(await list("?held=pipeline")).toEqual([v.referenceCode]);
    expect(await list("?held=capture")).toEqual([v.referenceCode]);
    expect(await list("?held=preservation")).toEqual([]);
    expect(await list("?held=nonsense")).toEqual(["co-1", "co-2", v.referenceCode]);
    expect(await list("?tasks=1")).toEqual(["co-1"]);
    expect(await list(`?tasks=1&project=${theirs}`)).toEqual([]);
  });

  it("finds a title pasted exactly, whatever its accents and their encoding, and still ignores accents", async () => {
    const titles = {
      "co-1": "Notari\u0301a segunda", // The accent is a character of its own.
      "co-2": "S\u00e3o Paulo, \u00c7a e l\u00e0",
      "co-3": "Dvo\u0159\u00e1k \u0141\u00f3d\u017a \u0416\u0438\u0432\u0430\u0433\u043e",
      "co-4": "\u{1D11E}".repeat(210),
    };
    for (const [code, title] of Object.entries(titles)) await catalogued(mine, code, { title });
    const list = async (q: string) => codes((await board(admin, `?q=${encodeURIComponent(q)}`)).data);
    for (const [code, title] of Object.entries(titles)) {
      expect(await list(title)).toEqual([code]);
      expect(await list(title.normalize("NFC"))).toEqual([code]);
      expect(await list(title.normalize("NFD"))).toEqual([code]);
    }
    expect(await list("notaria SEGUNDA")).toEqual(["co-1"]);
    expect(await list("sao paulo, ca e la")).toEqual(["co-2"]);
    expect(await list("\u0301")).toEqual(["co-1"]);
  });

  it("counts only the tasks the reader sees in the open-tasks filter", async () => {
    const v = await catalogued(mine, "co-1");
    // A task on the description filed in a project of others, with no volume record that would give it to the member.
    await seedTaskRow({ projectId: theirs, originUserId: admin.id, kind: "records.reading", subjectType: "description", subjectId: v.descriptionId, volumeDescriptionId: v.descriptionId });
    expect(codes((await board(admin, "?tasks=1")).data)).toEqual(["co-1"]);
    expect(codes((await board(member, "?tasks=1")).data)).toEqual([]);
    expect((await board(member)).data.board.rows[0]).toMatchObject({ tasks: [], moreTasks: 0 });
  });

  it("gives fifty rows a page, and the last page for a number past it", async () => {
    await seedReceivedVolumes({ count: 53, codePrefix: "co-p" });
    const first = (await board(admin)).data;
    expect(first.board).toMatchObject({ total: 53, page: 1, pageSize: 50 });
    expect(first.board.rows).toHaveLength(50);
    expect(codes((await board(admin, "?page=2")).data)).toEqual(["co-p-00051", "co-p-00052", "co-p-00053"]);
    expect((await board(admin, "?page=9")).data.board).toMatchObject({ page: 2 });
  });

  it("runs the same number of statements however many volumes the workspace has", async () => {
    const statements = async () => {
      const recorded = recordingD1();
      await board(admin, "", { db: recorded.db });
      expect(Math.max(...recorded.statements.map((s) => s.binds))).toBeLessThanOrEqual(100);
      return recorded.statements.length;
    };
    await seedReceivedVolumes({ count: 50, codePrefix: "co-p" });
    await catalogued(mine, "co-0");
    const few = await statements();
    await seedReceivedVolumes({ count: 300, codePrefix: "co-q" });
    expect(await statements()).toBe(few);
  });
});

describe("who opens it", () => {
  it("refuses a volunteer, and does not exist without the work system", async () => {
    const volunteer = makeUserContext({ id: (await createTestUser()).id, standing: "volunteer" });
    expect((await board(volunteer)).status).toBe(403);
    expect((await board(admin, "", { tenant: { workSystemEnabled: false } })).status).toBe(404);
  });
});

describe("a project's Overview", () => {
  it("shows the project's volumes in the same table, and links a shared volume through the project", async () => {
    const v = await catalogued(mine, "co-1");
    await holdVolume(theirs, v.volumeId, 2);
    await catalogued(theirs, "co-2");
    await catalogued(mine, "co-3");
    const { data } = await overview(admin, theirs);
    expect(codes(data)).toEqual(["co-1", "co-2"]);
    expect(data.board.rows[0].cells.cataloguing.href).toBe(`/projects/${theirs}/volumes/${v.volumeId}`);
    expect(codes((await overview(admin, theirs, `?project=${mine}`)).data)).toEqual(["co-1", "co-2"]);
    expect(codes((await overview(member, mine)).data)).toEqual(["co-1", "co-3"]);
  });

  it("counts the project's volumes that no description is linked to, which the table cannot list", async () => {
    await catalogued(mine, "co-1");
    await holdVolume(mine, await seedVolume({ projectId: mine, referenceCode: "co-loose" }), 1);
    const { data } = await overview(admin, mine);
    expect(codes(data)).toEqual(["co-1"]);
    expect(data.unlinked).toBe(1);
    // The link to the project's volumes is for those the page opens for.
    expect(data.mayOpenVolumes).toBe(true);
    expect((await overview(member, mine)).data).toMatchObject({ unlinked: 1, mayOpenVolumes: false });
    await run("UPDATE project_members SET role = 'lead' WHERE user_id = ?", member.id);
    expect((await overview(member, mine)).data.mayOpenVolumes).toBe(true);
  });

  it("refuses someone outside the project", async () => {
    expect((await overview(member, theirs)).status).toBe(403);
  });
});

// @version v0.12.0
