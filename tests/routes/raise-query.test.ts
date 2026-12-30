/**
 * Tests — raising a query from a passage
 *
 * This suite drives `/api/queries/raise` (`app/lib/queries/raise.server.ts`)
 * against workerd's D1. It pins that:
 *
 *   - the dialog opens filled in: the record's code, the field's label
 *     key and value, the area, and the projects that hold the record's
 *     volume, or the workspace's projects when it has none;
 *   - with `canvases=1` the record's manifest is read (a stub here) and
 *     its canvases listed with their image services;
 *   - a Cataloguer files a query into the backlog of the project chosen,
 *     with the boxes marked, each checked by the crop check (a stub);
 *   - filing refuses a value changed since the dialog read it, with the
 *     field's current text, and a passage that occurs twice;
 *   - a volunteer is offered only the projects of their own tasks on
 *     the record and files only there; on any other record the dialog
 *     answers 404 and filing is refused.
 *
 * No manifest or image is read from the network. Every value here is a
 * test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { holdVolume, seedVolume } from "../helpers/project-volumes";
import { envCtx, seedTaskWorld, writeIdOf, type TaskWorld } from "../helpers/task-envelope";
import { grantContext, impersonationContext, tenantContext, userContext, type User } from "../../app/context";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { assignTask, readTask } from "../../app/lib/tasks/envelope.server";
import { fileQuery } from "../../app/lib/queries/file.server";
import { loadRaise, manifestCanvases, raiseQuery } from "../../app/lib/queries/raise.server";
import type { CropCheck } from "../../app/lib/iiif-crops.server";
import type { TaskActor } from "../../app/lib/tasks/contract";
import * as route from "../../app/routes/api.queries.raise";

const SCOPE = "Declaran unos testigos, entre ellos Francisco de Barrajas y un vecino de Santa Fe.";
const MANIFEST = "https://iiif.example.test/m/manifest.json";
const manifest = {
  "@context": "http://iiif.io/api/presentation/3/context.json",
  type: "Manifest",
  items: [
    {
      id: "https://iiif.example.test/m/canvas/67",
      type: "Canvas",
      label: { none: ["img 53"] },
      width: 3100,
      height: 4100,
      items: [{ items: [{ body: { id: "https://iiif.example.test/img_0067/full/max/0/default.jpg", service: [{ id: "https://iiif.example.test/img_0067", type: "ImageService3", profile: "level0" }] } }] }],
    },
  ],
};

function ctx(user: User) {
  const c = new RouterContextProvider();
  c.set(userContext, user);
  c.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: true, authoritiesEnabled: true }));
  c.set(grantContext, null);
  c.set(impersonationContext, null);
  (c as any).cloudflare = { env };
  return c;
}

async function get(user: User, qs: string) {
  try {
    const res = (await route.loader({ request: new Request(`https://neogranadina.fisqua.test/api/queries/raise?${qs}`), context: ctx(user), params: {} } as any)) as Response;
    return { status: res.status, body: (await res.json()) as any };
  } catch (e) {
    if (e instanceof Response) return { status: e.status, body: null };
    throw e;
  }
}

async function post(user: User, body: unknown, cropCheck?: CropCheck) {
  const request = new Request("https://neogranadina.fisqua.test/api/queries/raise", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  try {
    const res = cropCheck ? await raiseQuery(request, ctx(user) as any, { cropCheck }) : ((await route.action({ request, context: ctx(user), params: {} } as any)) as Response);
    return { status: res.status, body: (await res.json()) as any };
  } catch (e) {
    if (e instanceof Response) return { status: e.status, body: null };
    throw e;
  }
}

describe("raising a query from a passage", () => {
  let w: TaskWorld;
  let code: string;
  const user = (a: TaskActor): User => makeUserContext({ id: a.userId, standing: a.standing });
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
    await env.DB.prepare("UPDATE descriptions SET scope_content = ?, iiif_manifest_url = ? WHERE id = ?").bind(SCOPE, MANIFEST, w.descId).run();
    code = (await env.DB.prepare("SELECT reference_code AS c FROM descriptions WHERE id = ?").bind(w.descId).first<{ c: string }>())!.c;
  });
  const qs = (id = () => w.descId) => `type=description&id=${id()}&field=scope_content`;
  const body = (over: Record<string, unknown> = {}) => ({
    record: { type: "description", id: w.descId },
    field: "scope_content",
    passage: "Francisco de Barrajas",
    currentValue: SCOPE,
    queryKind: "reading",
    projectId: w.projectId,
    filerReading: "Barajas",
    ...over,
  });

  it("opens filled in, offering the workspace's projects for a record with no volume", async () => {
    const { status, body } = await get(user(w.cat), qs());
    expect(status).toBe(200);
    expect(body).toMatchObject({ record: { type: "description", id: w.descId, referenceCode: code, manifestUrl: MANIFEST }, field: "scope_content", fieldLabelKey: "descriptions_admin:fields.scopeContent", value: SCOPE, area: "records", canvases: null });
    expect(body.projects.map((p: any) => p.id)).toEqual([w.projectId]);
  });

  it("offers the projects that hold the record's volume", async () => {
    const holding = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO projects (id, tenant_id, name, created_by, created_at, updated_at) VALUES (?, ?, 'Holding', ?, 1, 1)").bind(holding, T, w.lead.userId).run();
    await env.DB.prepare("UPDATE descriptions SET parent_id = ? WHERE id = ?").bind(w.volDesc, w.descId).run();
    const volumeId = await seedVolume({ projectId: holding, descriptionId: w.volDesc, referenceCode: "co-test-raise" });
    await holdVolume(holding, volumeId, 1);
    expect((await get(user(w.cat), qs())).body.projects.map((p: any) => p.id)).toEqual([holding]);
  });

  it("lists the manifest's canvases on request", async () => {
    const out = await loadRaise(new Request(`https://neogranadina.fisqua.test/api/queries/raise?${qs()}&canvases=1`), ctx(user(w.cat)) as any, { fetchJson: async () => manifest });
    expect(out.canvases).toEqual([
      { id: "https://iiif.example.test/m/canvas/67", label: "img 53", width: 3100, height: 4100, imageServiceId: "https://iiif.example.test/img_0067", serviceVersion: 3, level: 0 },
    ]);
    expect(manifestCanvases({ sequences: [] })).toEqual([]);
  });

  it("files a Cataloguer's query, with a box, into the backlog of the project chosen", async () => {
    const stub: CropCheck = async (crops) => ({ problems: [], crops: crops.map((c) => ({ ...c, level: 0 as const, imageSize: { width: 3100, height: 4100 }, tiles: [] })), notes: [] });
    const crop = { manifestUrl: MANIFEST, canvasId: manifest.items[0].id, imageServiceId: "https://iiif.example.test/img_0067", serviceVersion: 3, region: { x: 10, y: 20, w: 300, h: 40 }, frame: { width: 3100, height: 4100 }, label: "Box on image img 53" };
    const out = await post(user(w.cat), body({ crops: [crop], recommendation: { ruling: "keep-uncertain", text: "Francisco de Barrajas [?]", note: "Either spelling fits." } }), stub);
    expect(out.status).toBe(200);
    const task = await readTask(envCtx(null).db, T, out.body.taskId);
    expect(task).toMatchObject({ kind: "records.reading", state: "backlog", projectId: w.projectId, originUserId: w.cat.userId });
    const payload = JSON.parse((await env.DB.prepare("SELECT payload FROM query_tasks WHERE task_id = ?").bind(out.body.taskId).first<{ payload: string }>())!.payload);
    expect(payload).toMatchObject({ filerReading: "Barajas", recommendation: { ruling: "keep-uncertain" }, targets: [{ passage: "Francisco de Barrajas", currentValue: SCOPE }] });
    expect(payload.evidence.crops[0]).toMatchObject({ level: 0, frame: { width: 3100, height: 4100 } });
  });

  it("refuses a value changed since it was read, with the field's current text, and a passage that occurs twice", async () => {
    await env.DB.prepare("UPDATE descriptions SET scope_content = 'Otro texto de Francisco de Barrajas' WHERE id = ?").bind(w.descId).run();
    const changed = await post(user(w.cat), body());
    expect(changed).toMatchObject({ status: 409, body: { ok: false, reason: "value_changed", currentValue: "Otro texto de Francisco de Barrajas" } });
    const twice = await post(user(w.cat), body({ passage: "de", currentValue: "Otro texto de Francisco de Barrajas" }));
    expect(twice).toMatchObject({ status: 400, body: { reason: "passage" } });
  });

  it("refuses a passage that starts or ends mid-word", async () => {
    expect(await post(user(w.cat), body({ passage: "ncisco de Barrajas" }))).toMatchObject({ status: 400, body: { reason: "passage_words" } });
    expect(await post(user(w.cat), body({ passage: "Francisco de Barr" }))).toMatchObject({ status: 400, body: { reason: "passage_words" } });
  });

  it("keeps a volunteer to the records and projects of their own tasks", async () => {
    expect((await get(user(w.vol), qs())).status).toBe(404);
    expect((await post(user(w.vol), body())).body).toMatchObject({ ok: false, reason: "project_not_offered" });
    const held = await fileQuery(envCtx(null, { kinds: TASK_KINDS }), {
      queryKind: "reading",
      projectId: w.projectId,
      payload: { targets: [{ recordType: "description", id: w.descId, referenceCode: code, field: "scope_content", passage: "Santa Fe", currentValue: SCOPE }] },
      origin: { kind: "program", label: "Fisqua (bot)" },
      originUserId: w.lead.userId,
    });
    if (!held.ok) throw new Error(JSON.stringify(held));
    expect(await assignTask(envCtx(w.lead, { kinds: TASK_KINDS }), { taskId: held.taskId, to: w.vol, expectedWriteId: await writeIdOf(held.taskId) })).toEqual({ ok: true });
    expect((await get(user(w.vol), qs())).body.projects.map((p: any) => p.id)).toEqual([w.projectId]);
    expect((await get(user(w.vol), qs(() => w.descB))).status).toBe(404);
    expect((await post(user(w.vol), body())).status).toBe(200);
  });
});

// @version v0.12.0
