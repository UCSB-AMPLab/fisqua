/**
 * Tests — a volunteer's view of the workspace
 *
 * This suite pins the confinement that keeps a volunteer to My work,
 * the subjects of their own tasks and their settings. The layout's gate
 * (`confineVolunteer`) opens or answers 404 by route family alone. Each
 * route it opens checks, on the records it resolves from its own inputs
 * and method (`requireVolunteerTaskAccess`), that one of the volunteer's
 * tasks covers them: the viewer and the editor, outline and description
 * saves, the task's moves, comments, QC flags and re-segmentation
 * reports, each with a case where the query and the body name different
 * records. A re-segmentation report naming an entry of another volume
 * is refused for anyone. A membership in an unrelated or suspended
 * federation does not lift the confinement; Home sends them to My
 * work; with the workspace's volunteers switch off they have no
 * work-system access at all; anyone who is not only a volunteer passes
 * untouched. A capture QC review given to a volunteer leaves them
 * confined: the gate opens the review's viewer, tiles, drafts,
 * decisions and moves, and each of those routes answers 404 unless the
 * volunteer's open review covers the volume's current delivery. It also
 * pins the volunteer's sidebar: My work alone above My settings.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { giveQcReview } from "../helpers/qc-review";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T } from "../helpers/db";
import { createTestUser, storeAccess } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { seedThread } from "../helpers/record-threads";
import { seedDescription, seedEntry, seedMember, seedProject, seedRepository, seedVolume } from "../helpers/project-volumes";
import { giveTask } from "../helpers/task-envelope";
import { grantContext, impersonationContext, tenantContext, userContext, type User } from "../../app/context";
import { classifyVolunteer, confineVolunteer } from "../../app/lib/volunteer.server";
import { getSidebarSections, sidebarIsVolunteerOnly, sidebarUserFrom } from "../../app/components/layout/sidebar";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import * as entriesSave from "../../app/routes/api.entries.save";
import * as workflow from "../../app/routes/api.workflow";
import * as descriptionSave from "../../app/routes/api.description.save";
import * as commentsRoute from "../../app/routes/api.comments";
import * as commentRoute from "../../app/routes/api.comments.$id";
import * as commentResolve from "../../app/routes/api.comments.$id.resolve";
import * as qcFlags from "../../app/routes/api.qc-flags";
import * as reseg from "../../app/routes/api.resegmentation";
import * as viewerRoute from "../../app/routes/_auth.viewer.$projectId.$volumeId";
import * as editorRoute from "../../app/routes/_auth.description.$projectId.$entryId";
import * as captureViewerRoute from "../../app/routes/_auth.admin.capture.qc.$volumeId";
import * as captureTilesRoute from "../../app/routes/_auth.admin.capture.volumes.$volumeId.review-access";
import * as captureDraftsRoute from "../../app/routes/_auth.admin.capture.volumes.$volumeId.drafts";
import * as captureDecisionsRoute from "../../app/routes/_auth.admin.capture.volumes.$volumeId.decisions";
import * as captureTaskRoute from "../../app/routes/_auth.admin.capture.volumes.$volumeId.qc-task";

const ROUTES = {
  "api.entries.save": entriesSave,
  "api.workflow": workflow,
  "api.description.save": descriptionSave,
  "api.comments": commentsRoute,
  "api.comments.$id": commentRoute,
  "api.comments.$id.resolve": commentResolve,
  "api.qc-flags": qcFlags,
  "api.resegmentation": reseg,
  "_auth.viewer.$projectId.$volumeId": viewerRoute,
  "_auth.description.$projectId.$entryId": editorRoute,
} as const;
import { drizzle } from "drizzle-orm/d1";
import { DEFAULT_TEST_FEDERATION_ID } from "../helpers/db";
import { insertRow, seedReceivedVolumes } from "../helpers/media-pipeline";
import { recordingD1 } from "../helpers/recording-d1";
import { racingDb } from "../helpers/racing-d1";
import { captureWorld, currentDelivery, deliver, manifest, rows, volume, type CaptureWorld } from "../helpers/capture-world";
import { fileQcTask } from "../../app/lib/capture/qc-tasks.server";

/** Makes the person the doer of the capture QC review of a received volume of the workspace. */
async function assignCaptureReviewer(userId: string) {
  const { volumes } = await seedReceivedVolumes({ count: 1, codePrefix: `co-${crypto.randomUUID().slice(0, 6)}` });
  await giveQcReview({ tenantId: T, volumeId: volumes[0].id, userId });
}

async function outcome(
  user: User,
  path: string,
  opts: { volunteersEnabled?: boolean; document?: boolean; method?: string; json?: Record<string, unknown>; form?: Record<string, string>; digitization?: boolean } = {},
): Promise<number | string> {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: opts.volunteersEnabled ?? true, digitizationEnabled: opts.digitization ?? false }));
  ctx.set(grantContext, null);
  (ctx as any).cloudflare = { env };
  const headers: Record<string, string> = opts.document ? { "Sec-Fetch-Dest": "document" } : { "Sec-Fetch-Dest": "empty" };
  let body: BodyInit | undefined;
  if (opts.json) {
    headers["Content-Type"] = "application/json";
    body = JSON.stringify(opts.json);
  } else if (opts.form) {
    body = new URLSearchParams(opts.form);
    headers["Content-Type"] = "application/x-www-form-urlencoded";
  }
  const request = new Request(`https://neogranadina.fisqua.test${path}`, { method: opts.method ?? (body ? "POST" : "GET"), headers, body });
  try {
    await (confineVolunteer as any)({ request, context: ctx, params: {} }, async () => new Response(null));
    return 200;
  } catch (e) {
    if (e instanceof Response) return e.status >= 300 && e.status < 400 ? `→ ${e.headers.get("Location")}` : e.status;
    throw e;
  }
}

describe("a volunteer's confinement", () => {
  let vol: User, other: User, projectId: string, myVolume: string, theirVolume: string, myEntry: string, theirEntry: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    await env.DB.prepare("UPDATE tenants SET volunteers_enabled = 1 WHERE id = ?").bind(T).run();
    vol = makeUserContext({ id: (await createTestUser()).id, standing: "volunteer" });
    other = makeUserContext({ id: (await createTestUser()).id, standing: "cataloguer" });
    projectId = await seedProject(other.id);
    await seedMember(projectId, vol.id, "member", "volunteer");
    await seedMember(projectId, other.id, "cataloguer");
    myVolume = await seedVolume({ projectId, status: "unstarted" });
    theirVolume = await seedVolume({ projectId, status: "unstarted" });
    const approved = await seedVolume({ projectId, status: "approved" });
    myEntry = await seedEntry(approved, 0, "unassigned");
    theirEntry = await seedEntry(approved, 1, "unassigned");
    await giveTask("cataloguing.segmentation", projectId, { type: "volume", id: myVolume }, { userId: vol.id, standing: "volunteer" });
    await giveTask("cataloguing.segmentation", projectId, { type: "volume", id: theirVolume }, { userId: other.id });
    await giveTask("cataloguing.description", projectId, { type: "entry", id: myEntry }, { userId: vol.id, standing: "volunteer" });
    await giveTask("cataloguing.description", projectId, { type: "entry", id: theirEntry }, { userId: other.id });
  });

  it("opens My work and settings", async () => {
    for (const path of ["/mi-trabajo", "/configuracion"]) {
      expect([path, await outcome(vol, path)]).toEqual([path, 200]);
    }
  });

  it("changes no comment on a record through the comments API, and neither does an admin", async () => {
    const lead = makeUserContext({ id: other.id, isAdmin: true });
    await createTestEntity({ id: "ent-a", entityCode: "ne-a00001" });
    await createTestPlace({ id: "pl-a", placeCode: "nl-a00001" });
    const repository = await seedRepository();
    const description = await seedDescription({ repositoryId: repository, referenceCode: "co-test-c" });
    for (const [type, id] of [["entity", "ent-a"], ["place", "pl-a"], ["repository", repository], ["description", description]] as const) {
      const thread = await seedThread(type, id, vol.id);
      const before = await rows("SELECT * FROM comments WHERE id = ?", thread);
      for (const user of [vol, lead]) {
        expect(await handle(user, API("api.comments.$id"), "action", `/api/comments/${thread}`, { method: "DELETE" }, { id: thread })).toBe(404);
        expect(await handle(user, API("api.comments.$id"), "action", `/api/comments/${thread}`, { method: "PATCH", json: { body: "Other words" } }, { id: thread })).toBe(404);
        expect(await handle(user, API("api.comments.$id.resolve"), "action", `/api/comments/${thread}/resolve`, { method: "POST", json: { resolved: true } }, { id: thread })).toBe(404);
      }
      expect(await rows("SELECT * FROM comments WHERE id = ?", thread)).toEqual(before);
    }
  });

  const pageOf = async (volumeId: string) => {
    const id = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO volume_pages (id, tenant_id, volume_id, position, image_url, width, height, created_at) VALUES (?, ?, ?, 0, 'https://example.test/p', 10, 10, 1)").bind(id, T, volumeId).run();
    return id;
  };
  const entryVolume = async () => (await env.DB.prepare("SELECT volume_id FROM entries WHERE id = ?").bind(myEntry).first<{ volume_id: string }>())!.volume_id;

  it("lets a volunteer reach the work screens' routes by family; the routes check the records", async () => {
    for (const path of ["/api/entries/save", "/api/workflow", "/api/description/save", "/api/comments", "/api/comments/c1", "/api/qc-flags", "/api/resegmentation", `/projects/${projectId}/volumes/${theirVolume}`, `/projects/${projectId}/describe/${theirEntry}`]) {
      expect([path, await outcome(vol, path)]).toEqual([path, 200]);
    }
  });

  /** Runs a route's loader or action as `user` and gives the status it answers with. */
  async function handle(user: User, route: any, fn: "loader" | "action", path: string, init: { method?: string; json?: Record<string, unknown>; form?: Record<string, string> } = {}, params: Record<string, string> = {}, d1?: D1Database): Promise<number> {
    const ctx = new RouterContextProvider();
    ctx.set(userContext, user);
    ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: true }));
    ctx.set(grantContext, null);
    ctx.set(impersonationContext, null);
    (ctx as any).cloudflare = { env: d1 ? { ...env, DB: d1 } : env };
    await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any, async () => new Response(null));
    const headers: Record<string, string> = {};
    let body: BodyInit | undefined;
    if (init.json) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(init.json);
    } else if (init.form) {
      body = new URLSearchParams(init.form);
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    }
    const request = new Request(`https://neogranadina.fisqua.test${path}`, { method: init.method ?? (body ? "POST" : "GET"), headers, body });
    try {
      const out = await route[fn]({ request, context: ctx, params } as any);
      return out instanceof Response ? out.status : 200;
    } catch (e) {
      if (e instanceof Response) return e.status;
      throw e;
    }
  }
  const API = (name: keyof typeof ROUTES) => ROUTES[name];

  it("saves a volume's outline and moves its task only on a volume their task covers", async () => {
    const entriesJson = JSON.stringify([]);
    expect(await handle(vol, API("api.entries.save"), "action", "/api/entries/save", { form: { volumeId: theirVolume, entries: entriesJson } })).toBe(404);
    expect(await handle(vol, API("api.entries.save"), "action", "/api/entries/save", { form: { volumeId: await entryVolume(), entries: entriesJson } })).toBe(404);
    expect(await handle(vol, API("api.entries.save"), "action", "/api/entries/save", { form: { volumeId: myVolume, entries: entriesJson } })).toBe(200);
    expect(await handle(vol, API("api.workflow"), "action", "/api/workflow", { form: { volumeId: theirVolume, projectId, intent: "start" } })).toBe(404);
  });

  it("saves a description only on their own entry", async () => {
    // Refused before anything is read: the entry's own access check (403) or the volunteer's (404).
    expect([403, 404]).toContain(await handle(vol, API("api.description.save"), "action", "/api/description/save", { json: { entryId: theirEntry, fields: { title: "x" } } }));
    expect(await handle(vol, API("api.description.save"), "action", "/api/description/save", { json: { entryId: myEntry, fields: { title: "x" } } })).not.toBe(404);
  });

  it("opens the viewer and the editor only on what their tasks cover", async () => {
    const viewer = API("_auth.viewer.$projectId.$volumeId");
    const editor = API("_auth.description.$projectId.$entryId");
    expect(await handle(vol, viewer, "loader", "/", {}, { projectId, volumeId: myVolume })).toBe(200);
    expect(await handle(vol, viewer, "loader", "/", {}, { projectId, volumeId: await entryVolume() })).toBe(200);
    expect(await handle(vol, viewer, "loader", "/", {}, { projectId, volumeId: theirVolume })).toBe(404);
    expect(await handle(vol, editor, "loader", "/", {}, { projectId, entryId: myEntry })).toBe(200);
    expect(await handle(vol, editor, "loader", "/", {}, { projectId, entryId: theirEntry })).toBe(404);
  });

  it("refuses the viewer and the editor before reading the volume, its pages or the entry", async () => {
    const viewer = API("_auth.viewer.$projectId.$volumeId");
    const editor = API("_auth.description.$projectId.$entryId");
    const rec = recordingD1();
    expect(await handle(vol, viewer, "loader", "/", {}, { projectId, volumeId: theirVolume }, rec.db)).toBe(404);
    expect(rec.statements.filter((st) => /from "volumes"|from "volume_pages"|select \* from/i.test(st.sql) && !/task_records|tasks/.test(st.sql))).toEqual([]);
    const rec2 = recordingD1();
    expect(await handle(vol, editor, "loader", "/", {}, { projectId, entryId: theirEntry }, rec2.db)).toBe(404);
    expect(rec2.statements.filter((st) => /volume_pages|"volumes"\."name"|"entries"\."title"/i.test(st.sql))).toEqual([]);
  });

  it("refuses a volunteer the deletion of a thread whose replies are about a record their task does not cover, and deletes nothing", async () => {
    const page = await pageOf(myVolume);
    const root = crypto.randomUUID();
    const reply = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO comments (id, tenant_id, volume_id, page_id, author_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'root', 1, 1)").bind(root, T, myVolume, page, vol.id).run();
    await env.DB.prepare("INSERT INTO comments (id, tenant_id, volume_id, entry_id, parent_id, author_id, text, created_at, updated_at) VALUES (?, ?, (SELECT volume_id FROM entries WHERE id = ?), ?, ?, ?, 'reply', 1, 1)").bind(reply, T, theirEntry, theirEntry, root, other.id).run();
    expect(await handle(vol, API("api.comments.$id"), "action", `/api/comments/${root}`, { method: "DELETE" }, { id: root })).toBe(403);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM comments WHERE deleted_at IS NOT NULL").first<{ n: number }>())!.n).toBe(0);
  });

  it("a volunteer's thread deletion takes only the replies it checked; a reply added in between stays", async () => {
    const page = await pageOf(myVolume);
    const root = crypto.randomUUID();
    const checked = crypto.randomUUID();
    const late = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO comments (id, tenant_id, volume_id, page_id, author_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'root', 1, 1)").bind(root, T, myVolume, page, vol.id).run();
    await env.DB.prepare("INSERT INTO comments (id, tenant_id, volume_id, page_id, parent_id, author_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'r', 1, 1)").bind(checked, T, myVolume, page, root, vol.id).run();
    // A reply lands after the check and before the deletion's batch.
    const DB = racingDb(async () => {
      await env.DB.prepare("INSERT INTO comments (id, tenant_id, volume_id, entry_id, parent_id, author_id, text, created_at, updated_at) VALUES (?, ?, (SELECT volume_id FROM entries WHERE id = ?), ?, ?, ?, 'late', 2, 2)").bind(late, T, theirEntry, theirEntry, root, other.id).run();
    });
    expect(await handle(vol, API("api.comments.$id"), "action", `/api/comments/${root}`, { method: "DELETE" }, { id: root }, DB)).toBe(200);
    const state = (await env.DB.prepare("SELECT id, deleted_at FROM comments").all<{ id: string; deleted_at: number | null }>()).results;
    const deleted = new Map(state.map((r) => [r.id, r.deleted_at !== null]));
    expect([deleted.get(root), deleted.get(checked), deleted.get(late)]).toEqual([true, true, false]);
  });

  it("a volunteer's thread deletion takes a long thread whole, its checked replies in parts the database binds", async () => {
    const page = await pageOf(myVolume);
    const root = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO comments (id, tenant_id, volume_id, page_id, author_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'root', 1, 1)").bind(root, T, myVolume, page, vol.id).run();
    const stmt = env.DB.prepare("INSERT INTO comments (id, tenant_id, volume_id, page_id, parent_id, author_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'r', 1, 1)");
    await env.DB.batch(Array.from({ length: 120 }, () => stmt.bind(crypto.randomUUID(), T, myVolume, page, root, vol.id)));
    expect(await handle(vol, API("api.comments.$id"), "action", `/api/comments/${root}`, { method: "DELETE" }, { id: root })).toBe(200);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM comments WHERE deleted_at IS NOT NULL").first<{ n: number }>())!.n).toBe(121);
  });

  it("deletes, for anyone, only the replies in the request's workspace with their root", async () => {
    const page = await pageOf(myVolume);
    const root = crypto.randomUUID();
    const here = crypto.randomUUID();
    const elsewhere = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO comments (id, tenant_id, volume_id, page_id, author_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'root', 1, 1)").bind(root, T, myVolume, page, other.id).run();
    await env.DB.prepare("INSERT INTO comments (id, tenant_id, volume_id, page_id, parent_id, author_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'r', 1, 1)").bind(here, T, myVolume, page, root, other.id).run();
    await env.DB.prepare("INSERT INTO comments (id, tenant_id, volume_id, page_id, parent_id, author_id, text, created_at, updated_at) VALUES (?, '22222222-2222-4222-8222-222222222222', ?, ?, ?, ?, 'r', 1, 1)").bind(elsewhere, myVolume, page, root, other.id).run();
    const admin = await storeAccess(makeUserContext({ id: other.id, standing: "cataloguer", isAdmin: true }));
    expect(await handle(admin, API("api.comments.$id"), "action", `/api/comments/${root}`, { method: "DELETE" }, { id: root })).toBe(200);
    const deleted = (await env.DB.prepare("SELECT id FROM comments WHERE deleted_at IS NOT NULL ORDER BY id").all<{ id: string }>()).results.map((r) => r.id).sort();
    expect(deleted).toEqual([root, here].sort());
  });

  it("resolves a re-segmentation report only when its entry and volume belong together and to this workspace, and the volunteer's task covers them", async () => {
    const r = API("api.resegmentation");
    const admin = makeUserContext({ id: other.id, standing: "cataloguer", isAdmin: true });
    const flag = async (entryId: string, volumeId: string, tenantId = T) => {
      const id = crypto.randomUUID();
      await env.DB.prepare("INSERT INTO resegmentation_flags (id, tenant_id, volume_id, reported_by, entry_id, problem_type, affected_entry_ids, description, status, created_at) VALUES (?, ?, ?, ?, ?, 'other', '[]', 'x', 'open', 1)").bind(id, tenantId, volumeId, other.id, entryId).run();
      return id;
    };
    // An old flag on their entry naming another volume.
    const mismatched = await flag(myEntry, theirVolume);
    expect(await handle(admin, r, "action", "/api/resegmentation", { method: "PATCH", json: { flagId: mismatched } })).toBe(404);
    expect(await handle(vol, r, "action", "/api/resegmentation", { method: "PATCH", json: { flagId: mismatched } })).toBe(404);
    expect((await env.DB.prepare("SELECT status FROM resegmentation_flags WHERE id = ?").bind(mismatched).first<{ status: string }>())!.status).toBe("open");
    // A sound flag on someone else's entry: refused to the volunteer, resolved by the admin.
    const theirs = await flag(theirEntry, await entryVolume());
    expect(await handle(vol, r, "action", "/api/resegmentation", { method: "PATCH", json: { flagId: theirs } })).toBe(404);
    expect(await handle(admin, r, "action", "/api/resegmentation", { method: "PATCH", json: { flagId: theirs } })).toBe(200);
  });

  it("reads and writes comments only on what their tasks cover, by the record the handler acts on", async () => {
    const comments = API("api.comments");
    expect(await handle(vol, comments, "loader", `/api/comments?entryId=${myEntry}`)).toBe(200);
    expect(await handle(vol, comments, "loader", `/api/comments?entryId=${theirEntry}`)).toBe(404);
    expect(await handle(vol, comments, "loader", `/api/comments?pageId=${await pageOf(myVolume)}`)).toBe(200);
    const theirPage = await pageOf(theirVolume);
    expect(await handle(vol, comments, "loader", `/api/comments?pageId=${theirPage}`)).toBe(404);
    // A query naming their own entry does not cover a body naming another volume's page.
    expect(await handle(vol, comments, "action", `/api/comments?entryId=${myEntry}`, { json: { volumeId: theirVolume, pageId: theirPage, text: "x" } })).toBe(404);
    expect(await handle(vol, comments, "action", "/api/comments", { json: { volumeId: await entryVolume(), entryId: theirEntry, text: "x" } })).toBe(404);
    const comment = crypto.randomUUID();
    await env.DB.prepare("INSERT INTO comments (id, tenant_id, volume_id, page_id, author_id, text, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'x', 1, 1)").bind(comment, T, theirVolume, theirPage, other.id).run();
    expect(await handle(vol, API("api.comments.$id"), "action", `/api/comments/${comment}`, { method: "PATCH", json: { body: "y" } }, { id: comment })).toBe(404);
    expect(await handle(vol, API("api.comments.$id"), "action", `/api/comments/${comment}`, { method: "DELETE" }, { id: comment })).toBe(404);
    expect(await handle(vol, API("api.comments.$id.resolve"), "action", `/api/comments/${comment}/resolve`, { json: { resolved: true } }, { id: comment })).toBe(404);
  });

  it("reads and raises QC flags only on a volume their tasks cover, by the record the handler acts on", async () => {
    const qc = API("api.qc-flags");
    expect(await handle(vol, qc, "loader", `/api/qc-flags?volumeId=${myVolume}`)).toBe(200);
    // A page of their own volume beside another volume in the query does not open that volume.
    expect(await handle(vol, qc, "loader", `/api/qc-flags?volumeId=${theirVolume}&pageId=${await pageOf(myVolume)}`)).toBe(404);
    expect(await handle(vol, qc, "action", "/api/qc-flags", { json: { volumeId: theirVolume, pageId: await pageOf(theirVolume), problemType: "damaged", description: "x" } })).toBe(404);
  });

  it("reads and raises re-segmentation reports only on what their tasks cover, by the record the handler acts on", async () => {
    const r = API("api.resegmentation");
    expect(await handle(vol, r, "loader", `/api/resegmentation?volumeId=${myVolume}`)).toBe(200);
    expect(await handle(vol, reseg, "loader", `/api/resegmentation?volumeId=${theirVolume}&entryId=${myEntry}`)).toBe(404);
    expect(await handle(vol, reseg, "action", "/api/resegmentation", { json: { volumeId: await entryVolume(), entryId: theirEntry, problemType: "other", description: "x" } })).toBe(404);
  });

  it("refuses, for anyone, a re-segmentation report naming an entry of another volume, and writes nothing", async () => {
    const reseg = API("api.resegmentation");
    const lead = makeUserContext({ id: other.id, standing: "cataloguer", isAdmin: true });
    // Entry A of one volume, named with volume B of this workspace or of another.
    const otherProject = await seedProject(other.id, "22222222-2222-4222-8222-222222222222");
    const foreignVolume = await seedVolume({ projectId: otherProject, tenantId: "22222222-2222-4222-8222-222222222222" });
    for (const volumeId of [theirVolume, foreignVolume]) {
      expect(await handle(lead, reseg, "action", "/api/resegmentation", { json: { volumeId, entryId: myEntry, problemType: "other", description: "x" } })).toBe(400);
      expect(await handle(vol, reseg, "action", "/api/resegmentation", { json: { volumeId, entryId: myEntry, problemType: "other", description: "x" } })).toBe(400);
    }
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM resegmentation_flags").first<{ n: number }>())!.n).toBe(0);
  });

  it("stays confined with a membership in an unrelated federation, or in a suspended one", async () => {
    await env.DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, 'f2222222-2222-4222-8222-222222222222', 'staff', 1)").bind(crypto.randomUUID(), vol.id).run();
    expect(await outcome(vol, "/tablero")).toBe(404);
    await env.DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, ?, 'staff', 1)").bind(crypto.randomUUID(), vol.id, DEFAULT_TEST_FEDERATION_ID).run();
    expect(await outcome(vol, "/tablero")).toBe(200);
    await env.DB.prepare("UPDATE federations SET status = 'suspended' WHERE id = ?").bind(DEFAULT_TEST_FEDERATION_ID).run();
    expect(await outcome(vol, "/tablero")).toBe(404);
  });

  it("keeps a volunteer with a capture QC review confined, reaching the review's routes by family", async () => {
    await assignCaptureReviewer(vol.id);
    expect(await outcome(vol, "/tablero", { digitization: true })).toBe(404);
    expect(await outcome(vol, "/admin/capture/qc", { digitization: true })).toBe(404);
    expect(await outcome(vol, "/admin/capture/retakes", { digitization: true })).toBe(404);
    expect(await outcome(vol, "/admin/capture/volumes", { digitization: true })).toBe(404);
    expect(await outcome(vol, "/admin/capture/volumes/v1/reviewer", { digitization: true })).toBe(404);
    for (const path of ["/admin/capture/qc/v1", "/admin/capture/volumes/v1/review-access", "/admin/capture/volumes/v1/drafts", "/admin/capture/volumes/v1/decisions", "/admin/capture/volumes/v1/qc-task"]) {
      expect([path, await outcome(vol, path, { digitization: true })]).toEqual([path, 200]);
      expect([path, await outcome(vol, path, { digitization: true, volunteersEnabled: false })]).toEqual([path, 404]);
    }
  });

  it("does not confine someone who holds anything besides the Volunteer standing", async () => {
    // A federation member (a steward on their home workspace).
    await env.DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, ?, 'steward', 1)").bind(crypto.randomUUID(), vol.id, DEFAULT_TEST_FEDERATION_ID).run();
    expect(await outcome(vol, "/tablero")).toBe(200);
    await env.DB.prepare("DELETE FROM federation_memberships").run();
    // The platform admin flag, and the digitization admin flag.
    await env.DB.prepare("UPDATE users SET is_platform_admin = 1 WHERE id = ?").bind(vol.id).run();
    expect(await outcome(vol, "/tablero")).toBe(200);
    await env.DB.prepare("UPDATE users SET is_platform_admin = 0 WHERE id = ?").bind(vol.id).run();
    expect(await outcome(makeUserContext({ ...vol, isDigitizationAdmin: true }), "/tablero")).toBe(200);
    expect(await outcome(vol, "/tablero")).toBe(404);
  });

  it("answers 404 on every other route family", async () => {
    for (const path of ["/tablero", "/volumenes", "/comentarios", "/admin/descriptions/x/comments", "/admin/entities/x/comments", "/por-revisar", "/proyectos", "/search", "/handlists", "/records", `/projects/${projectId}/pendientes`, `/projects/${projectId}/overview`, "/admin/exports", "/users/x/activity", "/dashboard"]) {
      expect([path, await outcome(vol, path)]).toEqual([path, 404]);
    }
  });

  it("sends Home to My work", async () => {
    expect(await outcome(vol, "/dashboard", { document: true })).toBe("→ /mi-trabajo");
    expect(await outcome(vol, "/", { document: true })).toBe("→ /mi-trabajo");
  });

  it("gives no work-system access with the volunteers switch off", async () => {
    expect(await outcome(vol, "/mi-trabajo", { volunteersEnabled: false })).toBe(404);
    expect(await outcome(vol, `/projects/${projectId}/volumes/${myVolume}`, { volunteersEnabled: false })).toBe(404);
    expect(await outcome(vol, `/projects/${projectId}/describe/${myEntry}`, { volunteersEnabled: false })).toBe(404);
    expect(await outcome(vol, "/api/entries/save", { volunteersEnabled: false })).toBe(404);
    expect(await outcome(vol, "/configuracion", { volunteersEnabled: false })).toBe(200);
    expect(await outcome(vol, "/no-access", { volunteersEnabled: false })).toBe(200);
    expect(await outcome(vol, "/dashboard", { volunteersEnabled: false, document: true })).toBe("→ /no-access");
  });

  it("lets anyone who is not only a volunteer through", async () => {
    expect(await outcome(other, "/tablero")).toBe(200);
    const volunteerAdmin = makeUserContext({ id: vol.id, standing: "volunteer", isCollabAdmin: true });
    expect(await outcome(volunteerAdmin, "/tablero")).toBe(200);
  });
});

describe("the sidebar and the confinement classify alike", () => {
  beforeAll(applyMigrations);
  beforeEach(cleanDatabase);

  async function layout(user: User, digitizationEnabled = false) {
    const { loader } = await import("../../app/routes/_auth");
    const ctx = new RouterContextProvider();
    ctx.set(userContext, user);
    ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: true, digitizationEnabled }));
    ctx.set(grantContext, null);
    ctx.set(impersonationContext, null);
    (ctx as any).cloudflare = { env };
    return (await loader({ request: new Request("https://neogranadina.fisqua.test/mi-trabajo"), context: ctx, params: {} } as any)) as any;
  }

  it("for a plain volunteer, a capture reviewer, a federation member, a platform admin and a digitization admin", async () => {
    const make = async () => makeUserContext({ id: (await createTestUser()).id, standing: "volunteer" });
    const plain = await make();
    const reviewer = await make();
    await assignCaptureReviewer(reviewer.id);
    const member = await make();
    await env.DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, ?, 'staff', 1)").bind(crypto.randomUUID(), member.id, DEFAULT_TEST_FEDERATION_ID).run();
    const pa = await make();
    await env.DB.prepare("UPDATE users SET is_platform_admin = 1 WHERE id = ?").bind(pa.id).run();
    const digi = makeUserContext({ ...(await make()), isDigitizationAdmin: true });
    const expected: Array<[User, boolean]> = [[plain, true], [reviewer, true], [member, false], [pa, false], [digi, false]];
    for (const [u, only] of expected) {
      const tenant = makeTenantContext({ id: T, digitizationEnabled: true });
      const server = await classifyVolunteer(drizzle(env.DB), tenant, u, { hasGrant: false });
      const client = sidebarIsVolunteerOnly(sidebarUserFrom(await layout(u, true)));
      expect([u.id, server, client]).toEqual([u.id, only, only]);
    }
  });
});

describe("a volunteer's capture QC review", () => {
  let world: CaptureWorld;
  let vol: User, other: User, mine: string, theirs: string, myDelivery: string, theirDelivery: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    world = await captureWorld(["co-test-001", "co-test-002"]);
    await env.DB.prepare("UPDATE tenants SET volunteers_enabled = 1 WHERE id = ?").bind(T).run();
    mine = (await deliver(world, manifest([volume("co-test-001")]))).volumeId;
    theirs = (await deliver(world, manifest([volume("co-test-002")]))).volumeId;
    vol = await world.person({ name: "Test Volunteer", standing: "volunteer" });
    other = await world.person({ name: "Test Other Volunteer", standing: "volunteer" });
    for (const [volumeId, who] of [[mine, vol], [theirs, other]] as const) {
      const deliveryId = await currentDelivery(volumeId);
      expect((await fileQcTask(drizzle(env.DB), world.tenant, deliveryId, world.clock.now)).ok).toBe(true);
      await env.DB.prepare("UPDATE tasks SET state = 'assigned', assignee_id = ?, assigned_by = ?, assigned_at = 1 WHERE subject_id = ?")
        .bind(who.id, world.admin.id, deliveryId)
        .run();
    }
    myDelivery = await currentDelivery(mine);
    theirDelivery = await currentDelivery(theirs);
  });

  const ALL = [11, 12, 14].map((captuaRecordId) => ({ captuaRecordId, decision: "approved" }));
  // Only the review's doer sends it (`submitTask`).
  const MOVE_REFUSAL = { status: 403, json: { ok: false, reason: "not_allowed" } };
  const writeIdOf = async (deliveryId: string) =>
    (await env.DB.prepare("SELECT write_id FROM tasks WHERE subject_id = ?").bind(deliveryId).first<{ write_id: string }>())!.write_id;

  /** Runs a capture route's loader or action as `user` on `volumeId`, with `body` for an action, and gives the status it answers with. */
  async function run(user: User, route: any, fn: "loader" | "action", volumeId: string, body?: unknown, d1?: D1Database): Promise<number> {
    return (await answer(user, route, fn, volumeId, body, d1)).status;
  }

  /** As `run`, with the answer's JSON body (null for none). */
  async function answer(user: User, route: any, fn: "loader" | "action", volumeId: string, body?: unknown, d1?: D1Database): Promise<{ status: number; json: unknown }> {
    const ctx = new RouterContextProvider();
    ctx.set(userContext, user);
    ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true, volunteersEnabled: true, digitizationEnabled: true }));
    ctx.set(grantContext, null);
    ctx.set(impersonationContext, null);
    (ctx as any).cloudflare = { env: d1 ? { ...env, DB: d1 } : env };
    const request =
      fn === "action"
        ? new Request(`https://neogranadina.fisqua.test/admin/capture/volumes/${volumeId}/x`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
        : new Request(`https://neogranadina.fisqua.test/admin/capture/qc/${volumeId}`);
    try {
      const out = await route[fn]({ request, context: ctx, params: { volumeId } } as any);
      if (!(out instanceof Response)) return { status: 200, json: null };
      const text = await out.text();
      return { status: out.status, json: text ? JSON.parse(text) : null };
    } catch (e) {
      if (e instanceof Response) return { status: e.status, json: null };
      throw e;
    }
  }

  it("answers 404 on each route for a volume whose review is not theirs, with a valid body, before reading the volume's review", async () => {
    const cases: Array<[string, any, "loader" | "action", unknown]> = [
      ["viewer", captureViewerRoute, "loader", undefined],
      ["tiles", captureTilesRoute, "loader", undefined],
      ["drafts", captureDraftsRoute, "action", { manifestId: theirDelivery, records: ALL }],
      ["decisions", captureDecisionsRoute, "action", { manifestId: theirDelivery, records: ALL }],
      ["moves", captureTaskRoute, "action", { intent: "send", writeId: await writeIdOf(theirDelivery) }],
    ];
    for (const [name, route, fn, body] of cases) {
      const rec = recordingD1();
      expect([name, await run(vol, route, fn, theirs, body, rec.db)]).toEqual([name, 404]);
      expect([name, rec.statements.some((q) => /capture_qc_drafts|capture_qc_decisions|capture_qc_sets/.test(q.sql))]).toEqual([name, false]);
    }
    expect(await rows("SELECT * FROM capture_qc_drafts")).toEqual([]);
  });

  it("works through their own review on each route: opens it, writes drafts, sends it", async () => {
    expect(await run(vol, captureViewerRoute, "loader", mine)).toBe(200);
    // No review bucket is configured here: the tiles route's own answer.
    expect(await run(vol, captureTilesRoute, "loader", mine)).toBe(409);
    expect(await run(vol, captureDraftsRoute, "action", mine, { manifestId: myDelivery, records: ALL })).toBe(200);
    expect(await rows("SELECT captua_record_id FROM capture_qc_drafts ORDER BY captua_record_id")).toEqual([
      { captua_record_id: 11 },
      { captua_record_id: 12 },
      { captua_record_id: 14 },
    ]);
    // While their review holds the delivery, the signed-in decisions route refuses everyone.
    expect(await run(vol, captureDecisionsRoute, "action", mine, { manifestId: myDelivery, records: ALL })).toBe(409);
    expect(await run(vol, captureTaskRoute, "action", mine, { intent: "send", writeId: await writeIdOf(myDelivery) })).toBe(200);
    expect(await rows("SELECT state FROM capture_qc_sets WHERE delivery_id = ?", myDelivery)).toEqual([{ state: "approved" }]);
  });

  it("answers 404 once their review is withdrawn", async () => {
    await env.DB.prepare("UPDATE tasks SET state = 'withdrawn', closed_at = 1 WHERE assignee_id = ?").bind(vol.id).run();
    expect(await run(vol, captureViewerRoute, "loader", mine)).toBe(404);
    expect(await run(vol, captureTilesRoute, "loader", mine)).toBe(404);
    expect(await run(vol, captureDraftsRoute, "action", mine, { manifestId: myDelivery, records: ALL })).toBe(404);
    expect(await run(vol, captureDecisionsRoute, "action", mine, { manifestId: myDelivery, records: ALL })).toBe(404);
    expect(await run(vol, captureTaskRoute, "action", mine, { intent: "send", writeId: await writeIdOf(myDelivery) })).toBe(404);
    expect(await rows("SELECT * FROM capture_qc_drafts")).toEqual([]);
  });

  it("leaves someone who is not only a volunteer to the routes' own checks", async () => {
    const admin = makeUserContext({ ...(await world.person({ name: "Test Digitization Admin", standing: "volunteer" })), isDigitizationAdmin: true });
    await env.DB.prepare("UPDATE users SET is_digitization_admin = 1 WHERE id = ?").bind(admin.id).run();
    expect(await run(admin, captureViewerRoute, "loader", theirs)).toBe(200);
    expect(await run(admin, captureTilesRoute, "loader", theirs)).toBe(409);
    // Not the review's doer: the drafts route's bare 403.
    expect(await run(admin, captureDraftsRoute, "action", theirs, { manifestId: theirDelivery, records: ALL })).toBe(403);
    // A review holds the delivery: review_in_progress.
    expect(await run(admin, captureDecisionsRoute, "action", theirs, { manifestId: theirDelivery, records: ALL })).toBe(409);
    // Sending a review someone else does: the task envelope's own refusal, and the review stays where it was.
    const before = await rows("SELECT state, write_id FROM tasks WHERE subject_id = ?", theirDelivery);
    expect(await answer(admin, captureTaskRoute, "action", theirs, { intent: "send", writeId: await writeIdOf(theirDelivery) })).toEqual(MOVE_REFUSAL);
    expect(await rows("SELECT state, write_id FROM tasks WHERE subject_id = ?", theirDelivery)).toEqual(before);
  });
});

describe("a volunteer's sidebar", () => {
  const tenant = { workSystemEnabled: true, volunteersEnabled: true, vocabularyHubEnabled: true, publishPipelineEnabled: true, multiRepositoryEnabled: true, authoritiesEnabled: true, importsEnabled: true, digitizationEnabled: false };
  const user = {
    isAdmin: false, isSuperAdmin: false, isCollabAdmin: false, isArchiveUser: false, isUserManager: false, standing: "volunteer" as const,
    isRecordsAdmin: false, isAuthoritiesAdmin: false, isImportsAdmin: false, hasAnyProjectMembership: true, isCaptureWorker: false, isCaptureReviewer: false,
  };

  it("holds My work alone", () => {
    expect(getSidebarSections(user, tenant)).toEqual([{ items: [expect.objectContaining({ path: "/mi-trabajo", labelKey: "sidebar:my_work" })] }]);
  });

  it("holds nothing with the volunteers switch off", () => {
    expect(getSidebarSections(user, { ...tenant, volunteersEnabled: false })).toEqual([]);
  });
});

// @version v0.12.0
