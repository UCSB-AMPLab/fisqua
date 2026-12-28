/**
 * Tests — readers that derive a volume's project use any holding project
 *
 * This suite pins the access checks that start from a page, an entry, a
 * comment or a flag rather than from a project: `requirePageAccess`,
 * `requireEntryAccess`, and the comment, QC-flag, resegmentation and
 * entry-save endpoints. One volume is held by two projects; a person
 * whose only membership is in the second project may work on it, and
 * the activity rows of that work name the second project. A person in
 * neither project is refused, and a volume of another workspace is not
 * found. A lead of the second project is a lead on the shared volume.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { giveTask } from "../helpers/task-envelope";
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID as T, SECOND_TEST_TENANT_ID as OTHER_T } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedProject, seedVolume, holdVolume, seedMember, seedPage, seedEntry } from "../helpers/project-volumes";
import { tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";
import { requireEntryAccess, requirePageAccess } from "../../app/lib/permissions.server";

const db = drizzle(env.DB);

async function buildContext(user: User, tenantId: string = T) {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: tenantId, workSystemEnabled: true }));
  (ctx as any).cloudflare = { env };
  await i18nextMiddleware(
    { request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any,
    async () => new Response(null),
  );
  return ctx;
}

const json = (body: unknown) =>
  new Request("http://neogranadina.fisqua.test/", { method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json" } });
const form = (fields: Record<string, string>) =>
  new Request("http://neogranadina.fisqua.test/", {
    method: "POST",
    body: new URLSearchParams(fields),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
  });

async function statusOf(fn: () => Promise<unknown>): Promise<number> {
  try {
    const r = await fn();
    return r instanceof Response ? r.status : 200;
  } catch (err) {
    if (err instanceof Response) return err.status;
    throw err;
  }
}

const lastActivity = (event: string) =>
  env.DB.prepare("SELECT project_id FROM activity_log WHERE event = ? ORDER BY created_at DESC LIMIT 1").bind(event).first<{ project_id: string }>();

describe("volume role readers", () => {
  let owner: string, u: string, stranger: string, lead: string, pA: string, pB: string, v: string, page: string, entry: string;

  beforeAll(async () => {
    await applyMigrations();
  });

  beforeEach(async () => {
    await cleanDatabase();
    owner = (await createTestUser()).id;
    u = (await createTestUser()).id;
    stranger = (await createTestUser()).id;
    lead = (await createTestUser()).id;
    pA = await seedProject(owner);
    pB = await seedProject(owner);
    v = await seedVolume({ projectId: pA, status: "in_progress" });
    await holdVolume(pA, v, 10);
    await holdVolume(pB, v, 20);
    page = await seedPage(v, 1);
    entry = await seedEntry(v, 0);
    await seedMember(pA, owner, "lead");
    await seedMember(pB, u, "cataloguer");
    await seedMember(pB, lead, "lead");
    await giveTask("cataloguing.segmentation", pB, { type: "volume", id: v }, { userId: u });
  });

  it("requirePageAccess lets a member of the second project open a page of the shared volume", async () => {
    expect((await requirePageAccess(db, { id: T, workSystemEnabled: true }, page, u)).volume.projectId).toBe(pB);
  });

  it("requireEntryAccess lets a member of the second project reach an entry of the shared volume", async () => {
    const { volume, memberships } = await requireEntryAccess(db, { id: T, workSystemEnabled: true }, entry, u);
    expect(volume.projectId).toBe(pB);
    expect(memberships.map((m) => m.role)).toEqual(["member"]);
  });

  it("a comment, a QC flag, a resegmentation flag and an entry save by u on the shared volume are accepted", async () => {
    const ctx = await buildContext(makeUserContext({ id: u, standing: "cataloguer" }));
    const comments = await import("../../app/routes/api.comments");
    const qc = await import("../../app/routes/api.qc-flags");
    const reseg = await import("../../app/routes/api.resegmentation");
    const save = await import("../../app/routes/api.entries.save");
    const statuses = {
      comment: await statusOf(() => comments.action({ request: json({ volumeId: v, pageId: page, text: "A test comment" }), context: ctx, params: {} } as any)),
      entryComment: await statusOf(() => comments.action({ request: json({ volumeId: v, entryId: entry, text: "A test comment" }), context: ctx, params: {} } as any)),
      qcFlag: await statusOf(() => qc.action({ request: json({ volumeId: v, pageId: page, problemType: "damaged", description: "A test flag" }), context: ctx, params: {} } as any)),
      reseg: await statusOf(() => reseg.action({ request: json({ volumeId: v, entryId: entry, problemType: "other", description: "A test flag" }), context: ctx, params: {} } as any)),
      save: await statusOf(() =>
        save.action({
          request: form({ volumeId: v, entries: JSON.stringify([{ id: entry, volumeId: v, parentId: null, position: 0, startPage: 1, startY: 0, endPage: null, endY: null, type: null, title: null, modifiedBy: null }]) }),
          context: ctx,
          params: {},
        } as any),
      ),
    };
    expect(statuses).toEqual({ comment: 200, entryComment: 200, qcFlag: 200, reseg: 200, save: 200 });
  });

  it("the activity row of u's work names pB", async () => {
    const ctx = await buildContext(makeUserContext({ id: u }));
    const qc = await import("../../app/routes/api.qc-flags");
    await qc.action({ request: json({ volumeId: v, pageId: page, problemType: "damaged", description: "A test flag" }), context: ctx, params: {} } as any);
    expect((await lastActivity("qc_flag_raised"))?.project_id).toBe(pB);
  });

  it("a user in neither project is refused as before", async () => {
    await expect(requirePageAccess(db, { id: T, workSystemEnabled: true }, page, stranger)).rejects.toMatchObject({ status: 403 });
    const ctx = await buildContext(makeUserContext({ id: stranger }));
    const comments = await import("../../app/routes/api.comments");
    expect(await statusOf(() => comments.action({ request: json({ volumeId: v, pageId: page, text: "A test comment" }), context: ctx, params: {} } as any))).toBe(403);
  });

  it("a volume of another workspace is 404 as before", async () => {
    await expect(requirePageAccess(db, { id: OTHER_T, workSystemEnabled: true }, page, u, true)).rejects.toMatchObject({ status: 404 });
    await expect(requireEntryAccess(db, { id: OTHER_T, workSystemEnabled: true }, entry, u, true)).rejects.toMatchObject({ status: 404 });
  });

  it("a lead of pB is a lead on the shared volume's comments", async () => {
    const commentId = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO comments (id, tenant_id, volume_id, page_id, author_id, text, created_at, updated_at, resolved_at, resolved_by) VALUES (?, ?, ?, ?, ?, 'A test comment', 1, 1, 2, ?)",
    ).bind(commentId, T, v, page, owner, owner).run();
    const ctx = await buildContext(makeUserContext({ id: lead }));
    const resolve = await import("../../app/routes/api.comments.$id.resolve");
    // Reopening a comment is lead-only.
    expect(await statusOf(() => resolve.action({ request: json({ resolved: false }), context: ctx, params: { id: commentId } } as any))).toBe(200);
    expect((await lastActivity("comment_unresolved"))?.project_id).toBe(pB);
  });
});

// @version v0.12.0
