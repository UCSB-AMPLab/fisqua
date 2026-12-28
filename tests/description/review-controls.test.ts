/**
 * Tests — the description editor offers review to whoever may review
 *
 * This suite pins that the description editor's loader tells the page
 * to show Approve and Send back (`canReview`) to someone who may review
 * the entry's task while it is in review (its named reviewer, or a
 * project's Lead when no one is named), and to no one else: not the
 * doer, and not before the task is submitted. It also pins why the page
 * is read-only (`readOnlyReason`): the doer is told their work waits for
 * review, not that the entry is not theirs.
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
import { seedEntry, seedMember, seedProject, seedVolume } from "../helpers/project-volumes";
import { giveTask } from "../helpers/task-envelope";
import { tenantContext, userContext, type User } from "../../app/context";
import { i18nextMiddleware } from "../../app/middleware/i18next";

async function load(user: User, projectId: string, entryId: string) {
  const page = await import("../../app/routes/_auth.description.$projectId.$entryId");
  const ctx = new RouterContextProvider();
  ctx.set(userContext, user);
  ctx.set(tenantContext, makeTenantContext({ id: T, workSystemEnabled: true }));
  (ctx as any).cloudflare = { env };
  await i18nextMiddleware({ request: new Request("http://neogranadina.fisqua.test/?lang=en"), context: ctx, params: {} } as any, async () => new Response(null));
  return (await page.loader({ request: new Request("https://neogranadina.fisqua.test/"), context: ctx, params: { projectId, entryId } } as any)) as any;
}

describe("review controls in the description editor", () => {
  let lead: User, cat: User, rev: User, projectId: string, entryId: string;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    const u = async (standing: User["standing"]) => {
      const row = await createTestUser();
      return makeUserContext({ id: row.id, email: row.email, standing });
    };
    lead = await u("cataloguer");
    cat = await u("cataloguer");
    rev = await u("reviewer");
    projectId = await seedProject(lead.id);
    await seedMember(projectId, lead.id, "lead", "cataloguer");
    await seedMember(projectId, cat.id, "cataloguer");
    await seedMember(projectId, rev.id, "reviewer");
    const volumeId = await seedVolume({ projectId, status: "approved" });
    entryId = await seedEntry(volumeId, 0, "in_progress");
  });

  const toReview = async (reviewerId?: string) => {
    await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id }, { reviewerId });
    await env.DB.prepare("UPDATE tasks SET state = 'in_review', review_required = 1 WHERE subject_id = ?").bind(entryId).run();
    await env.DB.prepare("UPDATE entries SET description_status = 'described' WHERE id = ?").bind(entryId).run();
  };

  it("offers review to the named reviewer of work in review, not to the doer", async () => {
    await toReview(rev.id);
    expect((await load(rev, projectId, entryId)).canReview).toBe(true);
    expect((await load(cat, projectId, entryId)).canReview).toBe(false);
  });

  it("offers review to the project's Lead when no reviewer is named", async () => {
    await toReview();
    expect((await load(lead, projectId, entryId)).canReview).toBe(true);
  });

  it("tells the doer the work waits for review, and someone else that it is not theirs", async () => {
    await toReview(rev.id);
    expect((await load(cat, projectId, entryId)).readOnlyReason).toBe("in_review");
    expect((await load(rev, projectId, entryId)).readOnlyReason).toBe("not_assigned");
    await env.DB.prepare("UPDATE tasks SET state = 'done', review_outcome = 'approved', closed_at = 1 WHERE subject_id = ?").bind(entryId).run();
    await env.DB.prepare("UPDATE entries SET description_status = 'approved' WHERE id = ?").bind(entryId).run();
    expect((await load(cat, projectId, entryId)).readOnlyReason).toBe("status");
  });

  it("offers nothing before the work is submitted", async () => {
    await giveTask("cataloguing.description", projectId, { type: "entry", id: entryId }, { userId: cat.id });
    expect((await load(lead, projectId, entryId)).canReview).toBe(false);
    expect((await load(cat, projectId, entryId)).canReview).toBe(false);
  });
});

// @version v0.12.0
