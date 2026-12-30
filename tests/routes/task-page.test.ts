/**
 * Tests — a query task's page
 *
 * This suite drives the loader and the action of a query's page
 * (`/tareas/:taskId`) against workerd's D1. It pins that:
 *
 *   - the loader gives the page its targets with the value as it stands
 *     now, the evidence, the recommendation and what the person may do;
 *     a task of another kind, or none, answers 404;
 *   - a volunteer confined to their tasks reads only a query given to
 *     them; any other answers 404, on the loader and on the action;
 *   - a Reviewer is told their ruling would be applied without review
 *     (so the page confirms first), a Cataloguer is not, and a Reviewer
 *     ruling on a shared person is not either;
 *   - the action's moves go through the envelope: take, submit, send
 *     back with a note, edit with a note, approve, release with a note,
 *     a stale write id (409), and the group moves; each move's notes are
 *     on the page afterwards.
 *
 * The confined volunteer is gated on the route's own loader, as the
 * layout's gate lets `/tareas/:taskId` through. Every value here is a
 * test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { createTestEntity } from "../helpers/entities";
import { envCtx, seedTaskRow, seedTaskWorld, writeIdOf, type TaskWorld } from "../helpers/task-envelope";
import { grantContext, impersonationContext, tenantContext, userContext, type User } from "../../app/context";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { assignTask, readTask } from "../../app/lib/tasks/envelope.server";
import { fileQuery } from "../../app/lib/queries/file.server";
import type { TaskActor } from "../../app/lib/tasks/contract";
import * as page from "../../app/routes/_auth.tareas.$taskId";

const SCOPE = "Declaran unos testigos, entre ellos Francisco de Barrajas y un vecino de Santa Fe.";
const ctxOf = (a: TaskActor | null) => envCtx(a, { kinds: TASK_KINDS, tenant: { authoritiesEnabled: true } });

function routerCtx(user: User) {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: true, authoritiesEnabled: true }));
  ctx.set(grantContext, null);
  ctx.set(impersonationContext, null);
  (ctx as any).cloudflare = { env };
  return ctx;
}

async function load(user: User, taskId: string) {
  try {
    return { status: 200, data: (await page.loader({ request: new Request(`https://neogranadina.fisqua.test/tareas/${taskId}`), context: routerCtx(user), params: { taskId } } as any)) as any };
  } catch (e) {
    if (e instanceof Response) return { status: e.status, data: null };
    throw e;
  }
}

async function act(user: User, taskId: string, form: Record<string, string>) {
  const body = new FormData();
  for (const [k, v] of Object.entries(form)) body.set(k, v);
  try {
    const res = (await page.action({ request: new Request(`https://neogranadina.fisqua.test/tareas/${taskId}`, { method: "POST", body }), context: routerCtx(user), params: { taskId } } as any)) as Response;
    return { status: res.status, body: (await res.json()) as any };
  } catch (e) {
    if (e instanceof Response) return { status: e.status, body: null };
    throw e;
  }
}

describe("a query task's page", () => {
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

  async function file(payload: Record<string, unknown> = {}, queryKind: "reading" | "name-form" = "reading") {
    const out = await fileQuery(ctxOf(null), {
      queryKind,
      projectId: w.projectId,
      payload: {
        targets: [{ recordType: "description", id: w.descId, referenceCode: code, field: "scope_content", passage: "Francisco de Barrajas", currentValue: SCOPE }],
        evidence: { htr: [{ canvasId: "https://iiif.example.test/c/67", imageNumber: 67, lines: { from: 8, to: 8 }, text: "fran.co de barajas" }] },
        recommendation: { ruling: "keep-uncertain", text: "Francisco de Barrajas [?]", note: "Either spelling fits." },
        ...payload,
      },
      origin: { kind: "program", label: "Fisqua (bot)" },
      originUserId: w.lead.userId,
    });
    if (!out.ok) throw new Error(JSON.stringify(out));
    return out.taskId;
  }
  const give = async (taskId: string, to: TaskActor) => {
    const out = await assignTask(ctxOf(w.lead), { taskId, to, expectedWriteId: await writeIdOf(taskId) });
    if (!out.ok) throw new Error(out.reason);
  };

  it("gives the page the record, the evidence, the recommendation and the filer", async () => {
    const taskId = await file();
    const { status, data } = await load(user(w.cat), taskId);
    expect(status).toBe(200);
    expect(data).toMatchObject({ area: "records", queryKind: "reading", filer: "Fisqua (bot)", isDate: false });
    expect(data.targets[0]).toMatchObject({ passage: "Francisco de Barrajas", now: SCOPE, labelKey: "descriptions_admin:fields.scopeContent" });
    expect(data.evidence.htr).toHaveLength(1);
    expect(data.recommendation.ruling).toBe("keep-uncertain");
    expect(data.may).toEqual({ take: true, rule: false, review: false, release: false });
  });

  it("answers 404 for a task of another kind and for no task", async () => {
    const other = await seedTaskRow({ projectId: w.projectId, originUserId: w.lead.userId, subjectId: w.descId });
    expect((await load(user(w.cat), other)).status).toBe(404);
    expect((await load(user(w.cat), crypto.randomUUID())).status).toBe(404);
  });

  it("lets a confined volunteer read and act only on a query given to them", async () => {
    const mine = await file();
    const theirs = await file();
    await give(mine, w.vol);
    expect((await load(user(w.vol), mine)).status).toBe(200);
    expect((await load(user(w.vol), theirs)).status).toBe(404);
    expect((await act(user(w.vol), theirs, { intent: "take", writeId: await writeIdOf(theirs) })).status).toBe(404);
    const submitted = await act(user(w.vol), mine, { intent: "submit", writeId: await writeIdOf(mine), result: JSON.stringify({ outcome: "read-as", text: "Francisco de Barajas" }) });
    expect(submitted).toEqual({ status: 200, body: { ok: true, leftOut: 0, yourReview: 0 } });
  });

  it("tells a Reviewer their ruling skips review on a workspace's record, and not on a shared person", async () => {
    const taskId = await file();
    expect((await load(user(w.rev), taskId)).data.reviewWaived).toBe(true);
    expect((await load(user(w.cat), taskId)).data.reviewWaived).toBe(false);
    const e = (await createTestEntity({ entityCode: "ne-page01", displayName: "Pedro Gove" })).id;
    const shared = await file({ targets: [{ recordType: "entity", id: e, referenceCode: "ne-page01", field: "display_name", currentValue: "Pedro Gove" }], recommendation: undefined, evidence: {} });
    expect((await load(user(w.rev), shared)).data.reviewWaived).toBe(false);
  });

  it("takes, submits, sends back, edits and approves through the envelope, with the notes on the page", async () => {
    const taskId = await file();
    expect((await act(user(w.cat), taskId, { intent: "take", writeId: await writeIdOf(taskId) })).body).toEqual({ ok: true, leftOut: 0, yourReview: 0 });
    const ruling = JSON.stringify({ outcome: "keep-uncertain", text: "Francisco de Barrajas [?]" });
    expect((await act(user(w.cat), taskId, { intent: "submit", writeId: "stale", result: ruling })).status).toBe(409);
    expect((await act(user(w.cat), taskId, { intent: "submit", writeId: await writeIdOf(taskId), result: ruling, note: "Both spellings appear" })).body.ok).toBe(true);
    expect((await act(user(w.rev), taskId, { intent: "send_back", writeId: await writeIdOf(taskId), note: "" })).status).toBe(400);
    expect((await act(user(w.rev), taskId, { intent: "send_back", writeId: await writeIdOf(taskId), note: "See image 94" })).body.ok).toBe(true);
    const sentBack = (await load(user(w.cat), taskId)).data;
    expect(sentBack.may.rule).toBe(true);
    expect(sentBack.notes.map((n: any) => [n.event, n.note])).toEqual([["submitted", "Both spellings appear"], ["sent_back", "See image 94"]]);
    await act(user(w.cat), taskId, { intent: "submit", writeId: await writeIdOf(taskId), result: ruling });
    const inReview = (await load(user(w.rev), taskId)).data;
    expect(inReview.may.review).toBe(true);
    expect(inReview.result).toEqual({ outcome: "keep-uncertain", text: "Francisco de Barrajas [?]" });
    const edited = JSON.stringify({ outcome: "read-as", text: "Francisco de Barajas" });
    expect((await act(user(w.rev), taskId, { intent: "edit", writeId: await writeIdOf(taskId), result: edited })).status).toBe(400);
    expect((await act(user(w.rev), taskId, { intent: "edit", writeId: await writeIdOf(taskId), result: edited, note: "Image 94 reads Barajas" })).body.ok).toBe(true);
    expect(await readTask(ctxOf(null).db, T, taskId)).toMatchObject({ state: "done", reviewOutcome: "edited" });
  });

  it("releases only with a note", async () => {
    const taskId = await file();
    await give(taskId, w.cat);
    expect((await load(user(w.cat), taskId)).data.may.release).toBe(true);
    expect((await act(user(w.cat), taskId, { intent: "release", writeId: await writeIdOf(taskId) })).status).toBe(400);
    expect((await act(user(w.cat), taskId, { intent: "release", writeId: await writeIdOf(taskId), note: "Not my hand" })).body.ok).toBe(true);
    expect((await readTask(ctxOf(null).db, T, taskId))!.state).toBe("backlog");
  });

  it("offers the group and rules it in one move", async () => {
    const a = await file({ groupKey: "aht-011" });
    const b = await file({ groupKey: "aht-011" });
    await give(a, w.rev);
    const data = (await load(user(w.rev), a)).data;
    expect(data.group).toEqual({ open: 2, inReview: 0, inReviewTasks: [] });
    const out = await act(user(w.rev), a, { intent: "group_rule", writeId: data.task.writeId, result: JSON.stringify({ outcome: "omit", text: "" }) });
    expect(out.body).toEqual({ ok: true, leftOut: 0, yourReview: 0 });
    for (const id of [a, b]) expect((await readTask(ctxOf(null).db, T, id))!.state).toBe("done");
  });
});

// @version v0.12.0
