/**
 * Tests — describing an entry through its description task
 *
 * This suite drives `/api/description/save` against workerd's D1 with
 * an entry whose description task has been given to a cataloguer. It
 * pins that:
 *
 *   - only the doer autosaves; a cataloguer who is not the doer is
 *     refused, and the doer's first save starts the task and moves the
 *     entry to `in_progress`;
 *   - an admin's save on an entry someone holds and has not started
 *     moves the entry on, so its holder can submit it, and leaves the
 *     task as it was; with no holder the entry stays not started;
 *   - a submission with a required field empty comes back as 422 with
 *     the fields missing, and moves nothing;
 *   - a submission waits for review; the reviewer approves it, or sends
 *     it back with a note that also reaches the entry's comment thread,
 *     and the same task returns to its doer;
 *   - the doer cannot approve their own work;
 *   - a Reviewer who submits their own work approves the entry at once.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, test, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { RouterContextProvider } from "react-router";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { makeTenantContext, makeUserContext } from "../helpers/context";
import { seedEntry, seedMember, seedProject, seedVolume } from "../helpers/project-volumes";
import { db, giveTask } from "../helpers/task-envelope";
import { tenantContext, userContext, type User } from "../../app/context";
import { action } from "../../app/routes/api.description.save";
import { getCommentsForEntry } from "../../app/lib/comments.server";
import { openTaskFor } from "../../app/lib/tasks/subject-task.server";

function context(user: User): any {
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: DEFAULT_TEST_TENANT_ID, workSystemEnabled: true }));
  (ctx as any).cloudflare = { env };
  return ctx;
}

const FULL = { title: "Venta de tierras", resourceType: "texto", dateExpression: "1712", scopeContent: "Venta", language: "spa", extent: "2 folios" };

describe("describing an entry through its task", () => {
  let lead: User, cat: User, other: User, rev: User;
  let projectId: string, entryId: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const u = async (standing: User["standing"]) => {
      const row = await createTestUser();
      return makeUserContext({ id: row.id, email: row.email, standing });
    };
    lead = await u(null);
    cat = await u("cataloguer");
    other = await u("cataloguer");
    rev = await u("reviewer");
    projectId = await seedProject(lead.id);
    await seedMember(projectId, lead.id, "lead");
    await seedMember(projectId, cat.id, "cataloguer");
    await seedMember(projectId, other.id, "cataloguer");
    await seedMember(projectId, rev.id, "reviewer");
    const volumeId = await seedVolume({ projectId, status: "approved" });
    entryId = await seedEntry(volumeId, 0, "unassigned");
  });

  const post = async (as: User, body: Record<string, unknown>) => {
    const request = new Request("https://fisqua.test/api/description/save", {
      method: "POST",
      body: JSON.stringify({ entryId, ...body }),
      headers: { "Content-Type": "application/json" },
    });
    return (await action({ request, context: context(as), params: {} } as any)) as Response;
  };
  const statusOf = async () =>
    (await env.DB.prepare("SELECT description_status AS s FROM entries WHERE id = ?").bind(entryId).first<{ s: string }>())!.s;
  const task = () => openTaskFor(db(), DEFAULT_TEST_TENANT_ID, "cataloguing.description", { type: "entry", id: entryId });

  test("only the doer autosaves; their first save starts the task and the entry", async () => {
    await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id });
    expect((await post(other, { fields: { title: "Otro" } })).status).toBe(403);
    expect((await post(cat, { fields: { title: "Venta" } })).status).toBe(200);
    expect(await statusOf()).toBe("in_progress");
    expect((await task())!.state).toBe("in_progress");
  });

  test("an admin's save on an entry not started leaves its holder able to submit it as it is", async () => {
    await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id });
    const admin = makeUserContext({ id: (await createTestUser({ isAdmin: true })).id, isAdmin: true });
    expect((await post(admin, { fields: FULL })).status).toBe(200);
    expect(await statusOf()).toBe("in_progress");
    expect(await task()).toMatchObject({ state: "assigned", assigneeId: cat.id });
    expect((await post(cat, { action: "submit" })).status).toBe(200);
    expect(await statusOf()).toBe("described");
  });

  test("an admin's save on an entry nobody holds leaves it not started", async () => {
    const admin = makeUserContext({ id: (await createTestUser({ isAdmin: true })).id, isAdmin: true });
    expect((await post(admin, { fields: { title: "Venta" } })).status).toBe(200);
    expect(await statusOf()).toBe("unassigned");
  });

  test("a submission with a required field empty is refused with the fields missing", async () => {
    await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id });
    await post(cat, { fields: { title: "Venta" } });
    const res = await post(cat, { action: "submit" });
    expect(res.status).toBe(422);
    const body = (await res.json()) as { validationErrors: { field: string }[] };
    expect(body.validationErrors.map((e) => e.field)).toContain("scopeContent");
    expect(await statusOf()).toBe("in_progress");
  });

  test("a submission waits for review and the reviewer approves it", async () => {
    await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id });
    await post(cat, { fields: FULL });
    expect((await post(cat, { action: "submit" })).status).toBe(200);
    expect(await statusOf()).toBe("described");
    expect((await post(cat, { action: "approve" })).status).toBe(403);
    expect((await post(rev, { action: "approve" })).status).toBe(200);
    expect(await statusOf()).toBe("approved");
    expect(await task()).toBeNull();
  });

  test("a send-back returns the task with a note that reaches the comment thread", async () => {
    await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id });
    await post(cat, { fields: FULL });
    await post(cat, { action: "submit" });
    expect((await post(rev, { action: "send_back" })).status).toBe(400);
    expect((await post(rev, { action: "send_back", comment: "Revisa la fecha" })).status).toBe(200);
    expect(await statusOf()).toBe("in_progress");
    expect((await task())!.state).toBe("sent_back");
    const comments = await getCommentsForEntry(db(), entryId);
    expect(comments.map((c) => [c.text, c.authorRole])).toEqual([["Revisa la fecha", "reviewer"]]);
    // The doer's next save takes the task back.
    await post(cat, { fields: { extent: "3 folios" } });
    expect((await task())!.state).toBe("in_progress");
  });

  test("a Reviewer's own submission approves the entry at once", async () => {
    await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: rev.id, standing: "reviewer" });
    await post(rev, { fields: FULL });
    expect((await post(rev, { action: "submit" })).status).toBe(200);
    expect(await statusOf()).toBe("approved");
  });
});

// @version v0.12.0
