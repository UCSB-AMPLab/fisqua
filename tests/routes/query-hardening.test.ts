/**
 * Tests — what raising, filing and ruling queries must not let through
 *
 * This suite pins the hardening of the query tasks' filing, page and
 * group moves against workerd's D1:
 *
 *   - a person who may not file on a record learns nothing of its
 *     fields from a refused filing: the refusal comes before any value
 *     is compared, and carries no field text;
 *   - the raise endpoint files only into a project it offers that
 *     person for that record;
 *   - a value changed, or a passage made to occur twice, while the crops
 *     were being checked refuses the filing at write time, and nothing
 *     is written;
 *   - a passage selected in a date field files a date reading: the
 *     description's date expression, start and end together;
 *   - a group approval carries the write id of every task the page
 *     showed, and a task changed since refuses the whole approval;
 *   - a group ruling leaves out a task whose named reviewer is the
 *     person ruling, and says why, instead of failing;
 *   - the page reads the people of a task's history in chunks of at
 *     most 90 ids.
 *
 * Crop checks are stubs; no manifest is read. Every value here is a
 * test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { createTestUser } from "../helpers/auth";
import { holdVolume, seedVolume } from "../helpers/project-volumes";
import { recordingD1 } from "../helpers/recording-d1";
import { envCtx, seedTaskWorld, writeIdOf, type TaskWorld } from "../helpers/task-envelope";
import { grantContext, impersonationContext, tenantContext, userContext, type User } from "../../app/context";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { approveTask, assignTask, readTask, releaseTask, sendBackTask, submitGroupRuling, submitTask, withdrawTask } from "../../app/lib/tasks/envelope.server";
import { fileQuery } from "../../app/lib/queries/file.server";
import { actorNames, groupTokens } from "../../app/lib/queries/page.server";
import type { CropCheck } from "../../app/lib/iiif-crops.server";
import type { TaskActor } from "../../app/lib/tasks/contract";
import * as raiseRoute from "../../app/routes/api.queries.raise";
import * as page from "../../app/routes/_auth.tareas.$taskId";

const SCOPE = "Declaran unos testigos, entre ellos Francisco de Barrajas y un vecino de Santa Fe.";
const ctxOf = (a: TaskActor | null) => envCtx(a, { kinds: TASK_KINDS, tenant: { authoritiesEnabled: true } });

function routerCtx(user: User) {
  const c = new RouterContextProvider();
  c.set(userContext, user);
  c.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: true, authoritiesEnabled: true }));
  c.set(grantContext, null);
  c.set(impersonationContext, null);
  (c as any).cloudflare = { env };
  return c;
}

async function raise(user: User, body: unknown) {
  const request = new Request("https://neogranadina.fisqua.test/api/queries/raise", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const res = (await raiseRoute.action({ request, context: routerCtx(user), params: {} } as any)) as Response;
    return { status: res.status, body: (await res.json()) as any };
  } catch (e) {
    if (e instanceof Response) return { status: e.status, body: null };
    throw e;
  }
}

async function act(user: User, taskId: string, form: Record<string, string>) {
  const body = new FormData();
  for (const [k, v] of Object.entries(form)) body.set(k, v);
  const res = (await page.action({ request: new Request(`https://neogranadina.fisqua.test/tareas/${taskId}`, { method: "POST", body }), context: routerCtx(user), params: { taskId } } as any)) as Response;
  return { status: res.status, body: (await res.json()) as any };
}

async function load(user: User, taskId: string) {
  return (await page.loader({ request: new Request(`https://neogranadina.fisqua.test/tareas/${taskId}`), context: routerCtx(user), params: { taskId } } as any)) as any;
}

describe("query hardening", () => {
  let w: TaskWorld;
  let code: string;
  const user = (a: TaskActor): User => makeUserContext({ id: a.userId, standing: a.standing });
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
    await env.DB.prepare("UPDATE descriptions SET scope_content = ? WHERE id = ?").bind(SCOPE, w.descId).run();
    code = (await env.DB.prepare("SELECT reference_code AS c FROM descriptions WHERE id = ?").bind(w.descId).first<{ c: string }>())!.c;
  });

  const payload = (over: Record<string, unknown> = {}, target: Record<string, unknown> = {}) => ({
    targets: [{ recordType: "description", id: w.descId, referenceCode: code, field: "scope_content", passage: "Francisco de Barrajas", currentValue: SCOPE, ...target }],
    ...over,
  });
  async function file(over: Record<string, unknown> = {}, by: TaskActor | null = null) {
    const out = await fileQuery(ctxOf(by), { queryKind: "reading", projectId: w.projectId, payload: payload(over), origin: by ? { kind: "person" } : { kind: "program", label: "Fisqua (bot)" }, originUserId: by ? undefined : w.lead.userId });
    if (!out.ok) throw new Error(JSON.stringify(out));
    return out.taskId;
  }

  it("refuses a filing by someone who may not file there before comparing any value, and reveals no field text", async () => {
    const out = await raise(user(w.vol), { record: { type: "description", id: w.descId }, field: "scope_content", passage: "Francisco", currentValue: "a guess", queryKind: "reading", projectId: w.projectId });
    expect(out.status).toBe(403);
    expect(JSON.stringify(out.body ?? {})).not.toContain("Barrajas");
    const direct = await fileQuery(ctxOf(w.vol), { queryKind: "reading", projectId: w.projectId, payload: payload({}, { currentValue: "a guess" }), origin: { kind: "person" } });
    expect(direct).toEqual({ ok: false, reason: "not_allowed" });
  });

  it("files only into a project the endpoint offers for the record", async () => {
    const holding = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, 'Holding', ?, 1, 1)").bind(holding, T, w.lead.userId).run();
    await env.DB.prepare("UPDATE descriptions SET parent_id = ? WHERE id = ?").bind(w.volDesc, w.descId).run();
    await holdVolume(holding, await seedVolume({ projectId: holding, descriptionId: w.volDesc, referenceCode: "co-test-hold" }), 1);
    const body = { record: { type: "description", id: w.descId }, field: "scope_content", passage: "Francisco de Barrajas", currentValue: SCOPE, queryKind: "reading" };
    expect((await raise(user(w.cat), { ...body, projectId: w.projectId })).body).toMatchObject({ ok: false, reason: "project_not_offered" });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks").first<{ n: number }>())!.n).toBe(0);
    expect((await raise(user(w.cat), { ...body, projectId: holding })).body.ok).toBe(true);
  });

  it("refuses at write time a value changed while the crops were being checked", async () => {
    const crop = { manifestUrl: "https://iiif.example.test/m.json", canvasId: "https://iiif.example.test/c/1", imageServiceId: "https://iiif.example.test/i", serviceVersion: 3, region: { x: 1, y: 1, w: 10, h: 10 }, label: "Image 1" };
    const editing: CropCheck = async (crops) => {
      await env.DB.prepare("UPDATE descriptions SET scope_content = ? WHERE id = ?").bind(`${SCOPE} Francisco de Barrajas otra vez.`, w.descId).run();
      return { problems: [], crops: crops.map((c) => ({ ...c, level: 0 as const, imageSize: { width: 100, height: 100 }, tiles: [] })), notes: [] };
    };
    const out = await fileQuery(ctxOf(w.cat), { queryKind: "reading", projectId: w.projectId, payload: payload({ evidence: { crops: [crop] } }), origin: { kind: "person" }, cropCheck: editing });
    expect(out).toMatchObject({ ok: false, reason: "value_changed", currentValue: `${SCOPE} Francisco de Barrajas otra vez.` });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks").first<{ n: number }>())!.n).toBe(0);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM query_tasks").first<{ n: number }>())!.n).toBe(0);
  });

  it("files a date reading from a passage selected in a date field", async () => {
    await env.DB.prepare("UPDATE descriptions SET date_expression = '1580 a 1581', date_start = '1580', date_end = '1581' WHERE id = ?").bind(w.descId).run();
    const out = await raise(user(w.cat), {
      record: { type: "description", id: w.descId }, field: "date_start", passage: "1580", currentValue: "1580", queryKind: "reading", projectId: w.projectId,
      dateValues: { date_expression: "1580 a 1581", date_start: "1580", date_end: "1581" },
    });
    expect(out.body).toMatchObject({ ok: true });
    const stored = JSON.parse((await env.DB.prepare("SELECT payload FROM query_tasks WHERE task_id = ?").bind(out.body.taskId).first<{ payload: string }>())!.payload);
    expect(stored.targets.map((t: any) => [t.field, t.passage ?? null, t.currentValue])).toEqual([
      ["date_expression", null, "1580 a 1581"], ["date_start", null, "1580"], ["date_end", null, "1581"],
    ]);
  });

  it("refuses a group approval when a task the page showed has changed since", async () => {
    const a = await file({ groupKey: "g" });
    const b = await file({ groupKey: "g" }, null);
    expect((await submitGroupRuling(ctxOf(w.cat2), { kind: "records.reading", groupKey: "g", ruling: { outcome: "read-as", text: "Francisco de Barajas" } })).ok).toBe(true);
    const seen = await load(user(w.rev), a);
    expect(seen.group.inReviewTasks.map((x: any) => x.id).sort()).toEqual([a, b].sort());
    // Meanwhile another reviewer sends A back and its doer submits another ruling.
    expect((await sendBackTask(ctxOf(w.rev2), { taskId: a, note: "Look again", expectedWriteId: await writeIdOf(a) })).ok).toBe(true);
    expect((await submitTask(ctxOf(w.cat2), { taskId: a, result: { outcome: "omit", text: "" }, expectedWriteId: await writeIdOf(a) })).ok).toBe(true);
    const stale = await act(user(w.rev), a, { intent: "group_approve", writeId: seen.task.writeId, writeIds: JSON.stringify(Object.fromEntries(seen.group.inReviewTasks.map((x: any) => [x.id, x.writeId]))) });
    expect(stale.status).toBe(409);
    expect((await readTask(ctxOf(null).db, T, a))!.state).toBe("in_review");
    expect((await readTask(ctxOf(null).db, T, b))!.state).toBe("in_review");
  });

  it("gives a group approval the write id of the ruling the page shows, never a later one", () => {
    const shown = { id: "a", state: "in_review" as const, writeId: "w-shown" };
    // Read later, after a send-back and a new submission: the same task, another write id.
    const later = [{ id: "a", state: "in_review" as const, writeId: "w-later" }, { id: "b", state: "in_review" as const, writeId: "w-b" }];
    expect(groupTokens(shown, later)).toEqual([{ id: "a", writeId: "w-shown" }, { id: "b", writeId: "w-b" }]);
    // Shown in review but read later elsewhere: still sent, at the write id shown, so the approval is refused.
    expect(groupTokens(shown, [{ id: "a", state: "sent_back" as const, writeId: "w-x" }])).toEqual([{ id: "a", writeId: "w-shown" }]);
    // Not shown in review: not sent.
    expect(groupTokens({ ...shown, state: "assigned" as const }, later)).toEqual([{ id: "b", writeId: "w-b" }]);
  });

  it("records the tasks a group ruling covered, and an individual ruling clears them", async () => {
    const a = await file({ groupKey: "g3" });
    const b = await file({ groupKey: "g3" });
    expect((await submitGroupRuling(ctxOf(w.cat2), { kind: "records.reading", groupKey: "g3", ruling: { outcome: "omit", text: "" } })).ok).toBe(true);
    const ruledWith = async (id: string) => (await env.DB.prepare("SELECT ruled_with AS r FROM query_tasks WHERE task_id = ?").bind(id).first<{ r: string | null }>())!.r;
    expect(JSON.parse((await ruledWith(a))!).sort()).toEqual([a, b].sort());
    expect((await sendBackTask(ctxOf(w.rev), { taskId: a, note: "Again", expectedWriteId: await writeIdOf(a) })).ok).toBe(true);
    expect((await submitTask(ctxOf(w.cat2), { taskId: a, result: { outcome: "read-as", text: "Francisco de Barajas" }, expectedWriteId: await writeIdOf(a) })).ok).toBe(true);
    expect(await ruledWith(a)).toBeNull();
  });

  it("takes a task out of its group when its ruling is edited at approval, sent back or withdrawn; a plain approval keeps it", async () => {
    const ids = [await file({ groupKey: "g4" }), await file({ groupKey: "g4" }), await file({ groupKey: "g4" }), await file({ groupKey: "g4" })];
    const [plain, edited, back, gone] = ids;
    expect((await submitGroupRuling(ctxOf(w.cat2), { kind: "records.reading", groupKey: "g4", ruling: { outcome: "omit", text: "" } })).ok).toBe(true);
    const ruledWith = async (id: string) => (await env.DB.prepare("SELECT ruled_with AS r FROM query_tasks WHERE task_id = ?").bind(id).first<{ r: string | null }>())!.r;
    expect(await approveTask(ctxOf(w.rev), { taskId: plain, expectedWriteId: await writeIdOf(plain) })).toEqual({ ok: true });
    expect(await approveTask(ctxOf(w.rev), { taskId: edited, editedResult: { outcome: "read-as", text: "Francisco de Barajas" }, note: "Reads Barajas", expectedWriteId: await writeIdOf(edited) })).toEqual({ ok: true });
    expect(await sendBackTask(ctxOf(w.rev), { taskId: back, note: "Again", expectedWriteId: await writeIdOf(back) })).toEqual({ ok: true });
    expect(await withdrawTask(ctxOf(w.lead), { taskId: gone, note: "Duplicate", expectedWriteId: await writeIdOf(gone) })).toEqual({ ok: true });
    expect(JSON.parse((await ruledWith(plain))!).sort()).toEqual([...ids].sort());
    expect([await ruledWith(edited), await ruledWith(back), await ruledWith(gone)]).toEqual([null, null, null]);
  });

  it("leaves out of a group ruling a task whose named reviewer is the person ruling", async () => {
    const a = await file({ groupKey: "g2" });
    await assignTask(ctxOf(w.lead), { taskId: a, to: w.cat, reviewerId: w.rev.userId, expectedWriteId: await writeIdOf(a) });
    await releaseTask(ctxOf(w.cat), { taskId: a, note: "Not mine", expectedWriteId: await writeIdOf(a) });
    const out = await submitGroupRuling(ctxOf(w.rev), { kind: "records.reading", groupKey: "g2", ruling: { outcome: "read-as", text: "Francisco de Barajas" } });
    expect(out).toEqual({ ok: true, applied: [], inReview: [], leftOut: [{ taskId: a, reason: "your_review" }] });
    expect((await readTask(ctxOf(null).db, T, a))!.state).toBe("backlog");
  });

  it("reads the people of a task's history in chunks of at most 90", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 150; i++) ids.push((await createTestUser({ email: `p${i}-${crypto.randomUUID().slice(0, 6)}@example.test`, name: `P${i}` })).id);
    const recorded = recordingD1();
    const names = await actorNames(drizzle(recorded.db), ids);
    expect(names.size).toBe(150);
    expect(Math.max(...recorded.statements.map((s) => s.binds))).toBeLessThanOrEqual(90);
  });
});

// @version v0.12.0
