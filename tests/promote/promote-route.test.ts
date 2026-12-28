/**
 * Tests — the Create descriptions page
 *
 * This suite drives the page's loader and action
 * (`app/routes/_auth.admin.cataloguing.promote.tsx`, served from
 * `app/lib/promote/page.server.ts`) against workerd's D1, with a
 * manifest writer of the test's own. It pins that:
 *
 *   - a task's page opens to its doer, whoever may assign it, a Reviewer
 *     of its project and records admins (members of the project or not),
 *     and answers 404, on the page and every move, to anyone else, an
 *     unrelated Reviewer included; the page without a task is the
 *     workspace's view of description creation (its tasks, the volumes
 *     with entries ready and the manifests to write), open to records
 *     admins and workspace admins only, and nothing creates descriptions
 *     without a task;
 *   - a review move is refused to anyone who may open the task's page but
 *     may not review it;
 *   - the workspace view offers Make a task only to whoever can file the
 *     task, in a project holding the volume that they can assign in, for
 *     entries no open task covers, and loads only the manifests to write
 *     while the work system is off;
 *   - a retry is refused (`destination_changed`) when the workspace's
 *     manifest destination is not the one the manifests were built for;
 *   - a task's manifests to write stay listed, and can be written, after
 *     its volume is deleted;
 *   - an approval of 200 entries stays under 900 D1 calls with every
 *     manifest written, and manifests past the request's call budget stay
 *     pending for a retry; a workspace retry with a budget far below 104
 *     rows answers `destination_changed` when a row it never reads was
 *     built for another bucket, and counts every row storage refused;
 *     the workspace's list is read a page at a time (`PENDING_PAGE_SIZE`),
 *     with the total and the retry control on every page, with the work
 *     system on or off, and the page asked for is held to the pages there
 *     are (not a positive safe integer: page 1; past the last: the last,
 *     also after a retry leaves fewer rows than the page shown); a workspace retry of 200
 *     manifests to rebuild, their pages read from the volume's manifest,
 *     stays within 900 D1 calls too;
 *   - the page shows the last page each entry reaches, also when its row
 *     has none, and an approval is refused when that page moved since the
 *     submission;
 *   - the doer's submission stores each entry's `updated_at` as read
 *     then, and sends the task to review;
 *   - a records admin's approval creates the descriptions and writes
 *     their manifests; a Reviewer's is refused;
 *   - a manifest that cannot be written leaves its description marked
 *     pending, counted on the page, until "write again" writes it;
 *   - approving with changed codes needs a note and creates the
 *     descriptions under the new codes;
 *   - an entry edited after submission refuses the approval with
 *     `record_changed`, and the task stays in review;
 *   - a workspace without a storage destination is refused before
 *     anything is written, on a task and on the direct path.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser, storeAccess } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { holdVolume, seedMember, seedProject } from "../helpers/project-volumes";
import { codesFor, createVia, seedPromotionVolume, TEST_TARGET, type PromotionVolume } from "../helpers/promotion";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { I18nextProvider } from "react-i18next";
import i18next from "i18next";
import { createRoutesStub } from "react-router";
import resources from "../../app/locales";
import PromotePage from "../../app/routes/_auth.admin.cataloguing.promote";
import { PENDING_PAGE_SIZE } from "../../app/lib/promote/promote.server";
import { forceDeleteVolume } from "../../app/lib/volumes.server";
import { recordingD1 } from "../helpers/recording-d1";
import type { ManifestTarget } from "../../app/lib/promote/promote.server";
import { tenantContext, userContext, type User } from "../../app/context";
import { fileTask } from "../../app/lib/tasks/envelope.server";
import { loadTaskActor } from "../../app/lib/tasks/actor.server";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { loadPromotionTask, loadPromotePage, promotePageAction, type PromotePageDeps } from "../../app/lib/promote/page.server";
import { action as routeAction } from "../../app/routes/_auth.admin.cataloguing.promote";
import type { ManifestWriter } from "../../app/lib/pipeline/canonical.server";

const BASE = "https://manifests.example.test/neogranadina";
const n = async (q: string, ...binds: unknown[]) => (await env.DB.prepare(q).bind(...binds).first<{ n: number }>())!.n;

function ctxFor(user: User, envOver: Record<string, unknown> = {}, workSystemEnabled = true): any {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled }));
  (ctx as any).cloudflare = { env: { ...env, ...envOver }, ctx: { waitUntil: () => {} } };
  return ctx;
}

function writer(fail = false): ManifestWriter & { keys: string[] } {
  const keys: string[] = [];
  return {
    keys,
    async put(key) {
      // A definite refusal: storage answered, so nothing was written.
      if (fail) throw Object.assign(new Error("PUT refused"), { status: 403 });
      keys.push(key);
      return null;
    },
  };
}
const deps = (w: ManifestWriter, target: ManifestTarget = TEST_TARGET, callBudget?: number): PromotePageDeps => ({
  destination: async () => ({ writer: w, ...target }),
  ...(callBudget === undefined ? {} : { callBudget }),
});

async function post(user: User, fields: Record<string, string>, d: PromotePageDeps, workSystemEnabled = true) {
  const body = new FormData();
  for (const [k, v] of Object.entries(fields)) body.set(k, v);
  const res = await promotePageAction(new Request("http://neogranadina.fisqua.test/admin/cataloguing/promote", { method: "POST", body }), ctxFor(user, {}, workSystemEnabled), d);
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

const writeIdOf = async (taskId: string) => (await env.DB.prepare("SELECT write_id AS w FROM tasks WHERE id = ?").bind(taskId).first<{ w: string }>())!.w;
const stateOf = async (taskId: string) => (await env.DB.prepare("SELECT state AS s FROM tasks WHERE id = ?").bind(taskId).first<{ s: string }>())!.s;

describe("the Create descriptions page", () => {
  let lead: User, cat: User, rev: User, outsider: User, recordsAdmin: User, collabAdmin: User, workspaceAdmin: User;
  let projectId: string;
  let v: PromotionVolume;
  let taskId: string;

  beforeAll(applyMigrations);
  afterEach(() => {
    vi.restoreAllMocks();
  });
  beforeEach(async () => {
    await cleanDatabase();
    await env.DB.prepare("UPDATE federations SET manifest_base_url = 'https://manifests.example.test', manifest_bucket = 'test-manifests', manifest_endpoint = 'https://acct.r2.cloudflarestorage.com' WHERE id = (SELECT federation_id FROM tenants WHERE id = ?)").bind(T).run();
    const u = async (standing: User["standing"], over: Partial<User> = {}) => {
      const row = await createTestUser({ name: `${standing}-${crypto.randomUUID().slice(0, 4)}` });
      return storeAccess(makeUserContext({ id: row.id, email: row.email, name: row.name, standing, ...over }));
    };
    lead = await u("cataloguer");
    cat = await u("cataloguer");
    rev = await u("reviewer");
    outsider = await u("cataloguer");
    recordsAdmin = await u("cataloguer", { isRecordsAdmin: true });
    collabAdmin = await u("cataloguer", { isCollabAdmin: true });
    workspaceAdmin = await u("cataloguer", { isAdmin: true });
    projectId = await seedProject(lead.id);
    await seedMember(projectId, lead.id, "lead", "cataloguer");
    await seedMember(projectId, cat.id, "cataloguer");
    await seedMember(projectId, rev.id, "reviewer");
    v = await seedPromotionVolume({ projectId, count: 3 });
    await holdVolume(projectId, v.volumeId, 1);
    const db = drizzle(env.DB);
    const tenant = makeTenantContext({ id: T, workSystemEnabled: true });
    const out = await fileTask(
      { db, tenant: tenant as any, actor: await loadTaskActor(db, tenant, lead), now: Date.now(), kinds: TASK_KINDS },
      { kind: "cataloguing.promotion", projectId, subject: { type: "volume", id: v.volumeId }, origin: { kind: "person" }, assignTo: { userId: cat.id, standing: "cataloguer" }, payload: { entryIds: v.entryIds } },
    );
    if (!out.ok) throw new Error(out.reason);
    taskId = out.taskId;
  });

  const codes = (prefix = "co-test-d") => JSON.stringify(v.entryIds.map((id, i) => ({ id, referenceCode: `${prefix}00${i + 1}` })));
  const submit = async () => post(cat, { _action: "task_submit", taskId, writeId: await writeIdOf(taskId), pattern: "co-test-d", entries: codes() }, deps(writer()));

  it("opens a task's page to its doer, its assigner and records admins, and to no one else", async () => {
    expect(await status(loadPromotionTask(ctxFor(cat), taskId))).toBe(200);
    expect(await status(loadPromotionTask(ctxFor(lead), taskId))).toBe(200);
    expect(await status(loadPromotionTask(ctxFor(recordsAdmin), taskId))).toBe(200);
    expect(await status(loadPromotionTask(ctxFor(outsider), taskId))).toBe(404);
    const page = await loadPromotionTask(ctxFor(cat), taskId);
    expect(page.task.may).toMatchObject({ answer: true, review: false, approve: false, release: true });
    expect(page.entries.map((e) => e.id).sort()).toEqual([...v.entryIds].sort());
    expect(page.parent).toMatchObject({ id: v.parentId, title: "Protocolo 2" });
  });

  it("opens the workspace page of description creation to records admins and workspace admins, with the work system on", async () => {
    const req = new Request("http://neogranadina.fisqua.test/admin/cataloguing/promote");
    expect(await status(loadPromotePage(req, ctxFor(recordsAdmin)))).toBe(200);
    expect(await status(loadPromotePage(req, ctxFor(workspaceAdmin)))).toBe(200);
    expect(await status(loadPromotePage(req, ctxFor(recordsAdmin, {}, false)))).toBe(200);
    expect(await status(loadPromotePage(req, ctxFor(collabAdmin)))).toBe(404);
    expect(await status(loadPromotePage(req, ctxFor(cat)))).toBe(404);
    const page = await loadPromotePage(req, ctxFor(recordsAdmin));
    expect(page.tasks.map((t) => t.id)).toEqual([taskId]);
    // Every approved entry is covered by the open task: no volume is offered.
    expect(page.volumes).toEqual([]);
  });

  it("offers Make a task only to whoever can file it, in a project they can assign in, for entries no open task covers", async () => {
    await env.DB.prepare("UPDATE tasks SET state = 'withdrawn', closed_at = 1 WHERE id = ?").bind(taskId).run();
    // A second, archived project that also holds the volume is never the one linked.
    const archived = await seedProject(lead.id);
    await env.DB.prepare("UPDATE projects SET archived_at = 1 WHERE id = ?").bind(archived).run();
    await holdVolume(archived, v.volumeId, 0);
    const req = new Request("http://neogranadina.fisqua.test/admin/cataloguing/promote");
    const forAdmin = await loadPromotePage(req, ctxFor(workspaceAdmin));
    expect(forAdmin.volumes.map((x) => [x.id, x.promotableCount, x.projectId])).toEqual([[v.volumeId, 3, projectId]]);
    // A records admin who assigns no cataloguing work sees the volume without the link.
    const forRecords = await loadPromotePage(req, ctxFor(recordsAdmin));
    expect(forRecords.volumes.map((x) => [x.id, x.projectId])).toEqual([[v.volumeId, null]]);
  });

  it("loads only the manifests to write, without their tasks, while the work system is off", async () => {
    await submit();
    await post(recordsAdmin, { _action: "task_approve", taskId, writeId: await writeIdOf(taskId) }, deps(writer(true)));
    const page = await loadPromotePage(new Request("http://neogranadina.fisqua.test/admin/cataloguing/promote"), ctxFor(recordsAdmin, {}, false));
    expect(page.tasks).toEqual([]);
    expect(page.volumes).toEqual([]);
    expect(page.workSystem).toBe(false);
    expect(page.pending).toHaveLength(3);
    expect(page.pending.map((p) => p.taskId)).toEqual([null, null, null]);
  });

  it("keeps an unrelated Reviewer out of the task's page and its moves", async () => {
    await submit();
    const stranger = await storeAccess(makeUserContext({ id: (await createTestUser({ name: "stranger" })).id, standing: "reviewer" }));
    expect(await status(loadPromotionTask(ctxFor(stranger), taskId))).toBe(404);
    expect(await status(post(stranger, { _action: "task_send_back", taskId, writeId: await writeIdOf(taskId), note: "No" }, deps(writer())))).toBe(404);
    expect(await stateOf(taskId)).toBe("in_review");
    // A Reviewer who belongs to the project reviews it, as the review queue offers it.
    expect((await loadPromotionTask(ctxFor(rev), taskId)).task.may.review).toBe(true);
  });

  it("refuses a review move to an assigner who may open the page but may not review the task", async () => {
    await submit();
    const assigner = await storeAccess(makeUserContext({ id: (await createTestUser({ name: "assigner" })).id, standing: "reviewer", isCollabAdmin: true }));
    const page = await loadPromotionTask(ctxFor(assigner), taskId);
    expect(page.task.may.review).toBe(false);
    for (const move of ["task_send_back", "task_approve", "task_edit_approve"]) {
      const out = await post(assigner, { _action: move, taskId, writeId: await writeIdOf(taskId), note: "No", entries: "[]" }, deps(writer()));
      expect(out.status, move).toBe(403);
    }
    expect(await stateOf(taskId)).toBe("in_review");
  });

  it("stores each entry's updated_at at submission and sends the task to review", async () => {
    expect((await submit()).body).toEqual({ ok: true, moved: "task_submit" });
    expect(await stateOf(taskId)).toBe("in_review");
    const result = JSON.parse((await env.DB.prepare("SELECT result FROM tasks WHERE id = ?").bind(taskId).first<{ result: string }>())!.result);
    expect(result.pattern).toBe("co-test-d");
    expect(result.entries.map((e: any) => e.updatedAt)).toEqual([1, 1, 1]);
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(0);
  });

  it("creates the descriptions on a records admin's approval and writes their manifests; refuses a Reviewer", async () => {
    await submit();
    const refused = await post(rev, { _action: "task_approve", taskId, writeId: await writeIdOf(taskId) }, deps(writer()));
    expect(refused).toMatchObject({ status: 403, body: { ok: false, reason: "not_allowed" } });
    const w = writer();
    const out = await post(recordsAdmin, { _action: "task_approve", taskId, writeId: await writeIdOf(taskId) }, deps(w));
    expect(out).toEqual({ status: 200, body: { ok: true, moved: "task_approve", manifestsWritten: 3, manifestsPending: 0 } });
    expect(w.keys.sort()).toEqual(["iiif/co-test-d001/manifest.json", "iiif/co-test-d002/manifest.json", "iiif/co-test-d003/manifest.json"]);
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ? AND manifest_pending = 0", v.parentId)).toBe(3);
    expect(await stateOf(taskId)).toBe("done");
  });

  it("keeps descriptions whose manifest was not written pending until they are written again", async () => {
    await submit();
    const out = await post(recordsAdmin, { _action: "task_approve", taskId, writeId: await writeIdOf(taskId) }, deps(writer(true)));
    expect(out.body).toEqual({ ok: true, moved: "task_approve", manifestsWritten: 0, manifestsPending: 3 });
    expect((await loadPromotionTask(ctxFor(recordsAdmin), taskId)).pendingManifests).toBe(3);
    // Only records admins and workspace admins write them again.
    expect((await post(cat, { _action: "retry_manifests", taskId }, deps(writer()))).status).toBe(403);
    const again = await post(recordsAdmin, { _action: "retry_manifests", taskId }, deps(writer()));
    expect(again.body).toEqual({ ok: true, moved: "retry_manifests", manifestsWritten: 3, manifestsPending: 0 });
    expect((await loadPromotionTask(ctxFor(recordsAdmin), taskId)).pendingManifests).toBe(0);
  });

  it("approves with changed codes only with a note, and creates the descriptions under them", async () => {
    await submit();
    const fields = { _action: "task_edit_approve", taskId, entries: codes("co-test-e") };
    expect((await post(recordsAdmin, { ...fields, writeId: await writeIdOf(taskId) }, deps(writer()))).body).toMatchObject({ ok: false, reason: "note_required" });
    const out = await post(recordsAdmin, { ...fields, note: "Serie corregida", writeId: await writeIdOf(taskId) }, deps(writer()));
    expect(out.body).toMatchObject({ ok: true });
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE reference_code LIKE 'co-test-e00%'")).toBe(3);
  });

  it("refuses the approval with record_changed when an entry was edited after submission", async () => {
    await submit();
    await env.DB.prepare("UPDATE entries SET title = 'Otro', updated_at = 77 WHERE id = ?").bind(v.entryIds[0]).run();
    const out = await post(recordsAdmin, { _action: "task_approve", taskId, writeId: await writeIdOf(taskId) }, deps(writer()));
    expect(out).toMatchObject({ status: 409, body: { ok: false, reason: "record_changed" } });
    expect(await stateOf(taskId)).toBe("in_review");
  });

  it("shows the last page each entry reaches, and refuses the approval when the next entry's start moved after submission", async () => {
    await env.DB.prepare("UPDATE entries SET end_page = NULL, start_page = CASE id WHEN ? THEN 1 WHEN ? THEN 3 ELSE 4 END WHERE volume_id = ?").bind(v.entryIds[0], v.entryIds[1], v.volumeId).run();
    await env.DB.prepare("UPDATE volumes SET page_count = 4 WHERE id = ?").bind(v.volumeId).run();
    const shown = (await loadPromotionTask(ctxFor(cat), taskId)).entries;
    expect(shown.map((e) => [e.startPage, e.endPage])).toEqual([[1, 2], [3, 3], [4, 4]]);
    await submit();
    await env.DB.prepare("UPDATE entries SET start_page = 2 WHERE id = ?").bind(v.entryIds[1]).run();
    const out = await post(recordsAdmin, { _action: "task_approve", taskId, writeId: await writeIdOf(taskId) }, deps(writer()));
    expect(out).toMatchObject({ status: 409, body: { ok: false, reason: "record_changed" } });
  });

  it("refuses an approval before anything is written when the workspace has no storage destination", async () => {
    await submit();
    const body = new FormData();
    for (const [k, val] of Object.entries({ _action: "task_approve", taskId, writeId: await writeIdOf(taskId) })) body.set(k, val);
    const res = (await routeAction({ request: new Request("http://neogranadina.fisqua.test/admin/cataloguing/promote", { method: "POST", body }), context: ctxFor(recordsAdmin), params: {} } as any)) as Response;
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ ok: false, reason: "tenant_destination_unset" });
    expect(await stateOf(taskId)).toBe("in_review");
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(0);
  });

  it("never creates descriptions without a task, whatever the work system", async () => {
    for (const on of [true, false]) {
      const out = await post(recordsAdmin, { _action: "create", volumeId: v.volumeId, entries: codes() }, deps(writer()), on);
      expect(out.status).toBe(400);
    }
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE parent_id = ?", v.parentId)).toBe(0);
  });

  it("refuses a retry to a destination other than the one the manifests were built for", async () => {
    await submit();
    await post(recordsAdmin, { _action: "task_approve", taskId, writeId: await writeIdOf(taskId) }, deps(writer(true)));
    const w = writer();
    const out = await post(recordsAdmin, { _action: "retry_manifests", taskId }, deps(w, { ...TEST_TARGET, keyPrefix: "other/" }));
    expect(out.body).toEqual({ ok: false, reason: "destination_changed" });
    expect(w.keys).toEqual([]);
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE manifest_pending = 1")).toBe(3);
  });

  it("lists the task's manifests to write after its volume is deleted, and writes them", async () => {
    await submit();
    await post(recordsAdmin, { _action: "task_approve", taskId, writeId: await writeIdOf(taskId) }, deps(writer(true)));
    await forceDeleteVolume(drizzle(env.DB), v.volumeId, T);
    const page = await loadPromotionTask(ctxFor(recordsAdmin), taskId);
    expect(page.volume).toBeNull();
    expect(page.pendingManifests).toBe(3);
    const ws = await loadPromotePage(new Request("http://neogranadina.fisqua.test/admin/cataloguing/promote"), ctxFor(recordsAdmin));
    expect(ws.pending.map((p) => p.taskId)).toEqual([taskId, taskId, taskId]);
    const out = await post(recordsAdmin, { _action: "retry_manifests", taskId }, deps(writer()));
    expect(out.body).toEqual({ ok: true, moved: "retry_manifests", manifestsWritten: 3, manifestsPending: 0 });
  });

  it("approves 200 entries within the request's D1 call budget, and defers manifests past it", async () => {
    const big = await seedPromotionVolume({ projectId, count: 200 });
    const tenant = makeTenantContext({ id: T, workSystemEnabled: true });
    const filed = await fileTask(
      { db: drizzle(env.DB), tenant: tenant as any, actor: await loadTaskActor(drizzle(env.DB), tenant, lead), now: Date.now(), kinds: TASK_KINDS },
      { kind: "cataloguing.promotion", projectId, subject: { type: "volume", id: big.volumeId }, origin: { kind: "person" }, assignTo: { userId: cat.id, standing: "cataloguer" }, payload: { entryIds: big.entryIds } },
    );
    if (!filed.ok) throw new Error(filed.reason);
    const bigCodes = JSON.stringify(big.entryIds.map((id, i) => ({ id, referenceCode: `co-test-big${String(i + 1).padStart(3, "0")}` })));
    await post(cat, { _action: "task_submit", taskId: filed.taskId, writeId: await writeIdOf(filed.taskId), pattern: "co-test-big", entries: bigCodes }, deps(writer()));
    const approveWith = async (budget?: number) => {
      const recorded = recordingD1();
      const body = new FormData();
      for (const [k, val] of Object.entries({ _action: "task_approve", taskId: filed.taskId, writeId: await writeIdOf(filed.taskId) })) body.set(k, val);
      const res = await promotePageAction(
        new Request("http://neogranadina.fisqua.test/admin/cataloguing/promote", { method: "POST", body }),
        ctxFor(recordsAdmin, { DB: recorded.db }),
        deps(writer(), TEST_TARGET, budget),
      );
      return { calls: recorded.statements.length, body: (await res.json()) as any };
    };
    const out = await approveWith();
    expect(out.body).toEqual({ ok: true, moved: "task_approve", manifestsWritten: 200, manifestsPending: 0 });
    expect(out.calls).toBeLessThan(900);
    expect(await n("SELECT count(*) AS n FROM descriptions WHERE reference_code LIKE 'co-test-big%' AND manifest_pending = 0")).toBe(200);
  });

  it("retries 200 manifests to rebuild from the workspace page, their pages read from the volume's manifest, within the request's D1 call budget", async () => {
    const big = await seedPromotionVolume({ projectId, count: 200 });
    await createVia({ writer: writer(true), tenantId: T, volumeId: big.volumeId, entries: codesFor(big.entryIds, "co-test-big"), standard: "isadg", userId: recordsAdmin.id });
    // Every code changed, and the volume's pages are read from its manifest.
    await env.DB.prepare("UPDATE descriptions SET reference_code = reference_code || '-r' WHERE manifest_pending = 1").run();
    await env.DB.prepare("DELETE FROM volume_pages WHERE volume_id = ?").bind(big.volumeId).run();
    await env.DB.prepare("UPDATE volumes SET manifest_url = 'https://iiif.example.test/big/manifest.json' WHERE id = ?").bind(big.volumeId).run();
    const fetched: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      fetched.push(url);
      return Response.json({
        "@context": "http://iiif.io/api/presentation/3/context.json",
        id: url,
        type: "Manifest",
        label: { none: ["Big volume"] },
        homepage: [{ id: "https://zasqua.org/co-test-big", type: "Text" }],
        items: Array.from({ length: 201 }, (_, i) => ({
          id: `${url}/canvas/${i + 1}`,
          type: "Canvas",
          width: 10,
          height: 10,
          label: { none: [String(i + 1)] },
          items: [{ id: `${url}/page/${i + 1}`, type: "AnnotationPage", items: [{ id: `${url}/anno/${i + 1}`, type: "Annotation", motivation: "painting", target: `${url}/canvas/${i + 1}`, body: { id: `https://images.example.test/big/${i + 1}/full/max/0/default.jpg`, type: "Image", service: [{ id: `https://images.example.test/big/${i + 1}`, type: "ImageService3" }] } }] }],
        })),
      });
    });
    const recorded = recordingD1();
    const body = new FormData();
    body.set("_action", "retry_manifests");
    const w = writer();
    const res = await promotePageAction(new Request("http://neogranadina.fisqua.test/admin/cataloguing/promote", { method: "POST", body }), ctxFor(recordsAdmin, { DB: recorded.db }), deps(w));
    const out = (await res.json()) as any;
    expect(fetched.length).toBeGreaterThan(0);
    expect(recorded.statements.length).toBeLessThanOrEqual(900);
    expect(out.ok).toBe(true);
    expect(w.keys.length).toBeGreaterThan(0);
    expect(w.keys.length + out.manifestsPending).toBe(200);
    expect(out.manifestsWritten).toBe(w.keys.length);
    expect(w.keys.every((k) => k.endsWith("-r/manifest.json"))).toBe(true);
  });

  it("answers destination_changed when a row the run never reads was built for another bucket, and counts every row storage refused", async () => {
    const big = await seedPromotionVolume({ projectId, count: 104 });
    await createVia({ writer: writer(true), tenantId: T, volumeId: big.volumeId, entries: codesFor(big.entryIds, "co-test-p"), standard: "isadg", userId: recordsAdmin.id });
    await env.DB.prepare("UPDATE pending_manifests SET attempted_at = NULL, last_error = NULL").run();
    // A request budget of 200 leaves the writer pages of a dozen or so rows, far fewer than 104.
    const refused = await post(recordsAdmin, { _action: "retry_manifests" }, deps(writer(true), TEST_TARGET, 200));
    expect(refused.body).toMatchObject({ ok: true, moved: "retry_manifests", manifestsWritten: 0, manifestsPending: 104 });
    await env.DB.prepare("UPDATE pending_manifests SET attempted_at = NULL, last_error = NULL").run();
    await env.DB.prepare("UPDATE pending_manifests SET bucket = 'other-bucket' WHERE object_key = 'iiif/co-test-p104/manifest.json'").run();
    const w = writer();
    const moved = await post(recordsAdmin, { _action: "retry_manifests" }, deps(w, TEST_TARGET, 200));
    // The run stops well before the last key, which it never reads: the final count finds it.
    expect(moved.body).toEqual({ ok: false, reason: "destination_changed" });
    expect(w.keys.length).toBeGreaterThan(0);
    expect(w.keys.length).toBeLessThan(60);
    expect(w.keys).not.toContain("iiif/co-test-p104/manifest.json");
    expect(await n("SELECT count(*) AS n FROM pending_manifests")).toBe(104 - w.keys.length);
  });

  it("lists the workspace's manifests to write a page at a time, with the total and the retry control on every page", async () => {
    for (const [count, prefix] of [[200, "co-test-l"], [30, "co-test-m"]] as const) {
      const vol = await seedPromotionVolume({ projectId, count });
      await createVia({ writer: writer(true), tenantId: T, volumeId: vol.volumeId, entries: codesFor(vol.entryIds, prefix), standard: "isadg", userId: recordsAdmin.id });
    }
    const inst = i18next.createInstance();
    await (inst.init as (o: unknown) => Promise<unknown>)({ lng: "en", fallbackLng: "es", defaultNS: "common", resources, interpolation: { escapeValue: false } });
    for (const workSystem of [true, false]) {
      for (const [page, rows] of [[1, PENDING_PAGE_SIZE], [3, 30]] as const) {
        const view = await loadPromotePage(new Request(`http://neogranadina.fisqua.test/admin/cataloguing/promote?page=${page}`), ctxFor(recordsAdmin, {}, workSystem));
        expect(view.pending).toHaveLength(rows);
        expect(view.pendingTotal).toBe(230);
        const Stub = createRoutesStub([{ path: "/admin/cataloguing/promote", Component: () => React.createElement(PromotePage as any, { loaderData: { mode: "workspace", ...view } }) }]);
        const html = renderToStaticMarkup(React.createElement(I18nextProvider, { i18n: inst }, React.createElement(Stub, { initialEntries: [`/admin/cataloguing/promote?page=${page}`] })));
        expect(html).toContain("230 descriptions of this workspace are still waiting for their manifests.");
        expect(html).toContain("Create the missing manifests");
        expect(html).toContain(page === 1 ? "Showing 1–100 of 230" : "Showing 201–230 of 230");
      }
    }
  });

  it("holds the list's page to the pages there are, whatever ?page= asks for", async () => {
    for (const [count, prefix] of [[200, "co-test-l"], [30, "co-test-m"]] as const) {
      const vol = await seedPromotionVolume({ projectId, count });
      await createVia({ writer: writer(true), tenantId: T, volumeId: vol.volumeId, entries: codesFor(vol.entryIds, prefix), standard: "isadg", userId: recordsAdmin.id });
    }
    const view = (page: string) => loadPromotePage(new Request(`http://neogranadina.fisqua.test/admin/cataloguing/promote?page=${page}`), ctxFor(recordsAdmin));
    for (const [asked, page, rows] of [["-2", 1, 100], ["abc", 1, 100], ["2x", 1, 100], ["0", 1, 100], ["2", 2, 100], ["4", 3, 30], ["9007199254740991", 3, 30], ["9007199254740992", 1, 100], ["100000000000000000", 1, 100]] as const) {
      const v = await view(asked);
      expect({ asked, page: v.pendingPage, rows: v.pending.length }).toEqual({ asked, page, rows });
    }
    // A retry that leaves 50 rows while page 3 is shown: the page shown is the first, with the 50.
    await env.DB.prepare("DELETE FROM pending_manifests WHERE description_id IN (SELECT description_id FROM pending_manifests ORDER BY object_key LIMIT 180)").run();
    const after = await view("3");
    expect(after.pendingTotal).toBe(50);
    expect(after.pendingPage).toBe(1);
    expect(after.pending).toHaveLength(50);
  });

  it("leaves every manifest pending, unread and unmarked, when the request has no room left to start, for a retry", async () => {
    await submit();
    const body = new FormData();
    for (const [k, val] of Object.entries({ _action: "task_approve", taskId, writeId: await writeIdOf(taskId) })) body.set(k, val);
    const res = await promotePageAction(new Request("http://neogranadina.fisqua.test/admin/cataloguing/promote", { method: "POST", body }), ctxFor(recordsAdmin), deps(writer(), TEST_TARGET, 1));
    // No room left to start: nothing is written or marked, and every manifest is counted as waiting.
    expect(await res.json()).toEqual({ ok: true, moved: "task_approve", manifestsWritten: 0, manifestsPending: 3 });
    expect(await n("SELECT count(*) AS n FROM pending_manifests WHERE last_error IS NULL")).toBe(3);
    const again = await post(recordsAdmin, { _action: "retry_manifests", taskId }, deps(writer()));
    expect(again.body).toEqual({ ok: true, moved: "retry_manifests", manifestsWritten: 3, manifestsPending: 0 });
  });
});

// @version v0.12.0
