/**
 * Tests — who hears of a task event
 *
 * This suite covers `enqueueTaskNotifications` in
 * `app/lib/notifications.server.ts`: for each of the four task events,
 * the recipients who get an outbox row and those who deliberately do
 * not. Tasks are written straight to the table with `seedTaskRow`, so
 * the envelope's own moves (which enqueue as well) stay out of the way.
 *
 * FIXTURES are the envelope suites' workspace (`seedTaskWorld`), with a
 * project whose members are the lead (as lead), a cataloguer (as a
 * second lead, for the doer who is also a lead) and another cataloguer
 * (as a plain member), a Reviewer who is a member and one who is not
 * (standings are written by the tests that need them), and a federation with one steward and one staff
 * member, so each audience is tested against a near miss.
 *
 * The envelope passes the audience its move set (`to`): a person, the
 * stewards' pool, or the project's leads and Reviewers. A recipient must reach the
 * task's workspace, by home or by a federation grant; anyone else gets
 * no row, whoever named them.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { db, seedTaskRow, seedTaskWorld, type TaskWorld } from "../helpers/task-envelope";
import { enqueueTaskNotifications } from "../../app/lib/notifications.server";
import { listFederationStewardIds } from "../../app/lib/federation.server";

type Row = Record<string, unknown>;

const outbox = async (taskId: string) =>
  (
    await env.DB.prepare(
      "SELECT user_id, kind, task_id, decision_id, actor_user_id, sent_at FROM notification_outbox WHERE task_id = ? ORDER BY user_id",
    )
      .bind(taskId)
      .all<Row>()
  ).results;
const recipients = async (taskId: string) => (await outbox(taskId)).map((r) => r.user_id as string).sort();

describe("enqueueTaskNotifications", () => {
  let w: TaskWorld;
  let lead: string, cat: string, cat2: string, rev: string, rev2: string, steward: string, staff: string;

  beforeAll(async () => {
    await applyMigrations();
  });
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedTaskWorld();
    ({ userId: lead } = w.lead);
    ({ userId: cat } = w.cat);
    ({ userId: cat2 } = w.cat2);
    ({ userId: rev } = w.rev);
    ({ userId: rev2 } = w.rev2);
    ({ userId: steward } = w.steward);
    staff = w.memberAdminReviewer.userId;
    await member(cat, "lead");
    await member(cat2, "member");
    const fed = (userId: string, role: string) =>
      env.DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, ?, ?, 1)")
        .bind(crypto.randomUUID(), userId, DEFAULT_TEST_FEDERATION_ID, role)
        .run();
    // A member of the staff here, and no admin.
    await env.DB.prepare("UPDATE users SET is_admin = 0 WHERE id = ?").bind(staff).run();
    await fed(staff, "staff");
  });

  const member = (userId: string, role: string) =>
    env.DB.prepare("INSERT INTO project_members (id, project_id, user_id, role, created_at) VALUES (?, ?, ?, ?, 1)")
      .bind(crypto.randomUUID(), w.projectId, userId, role)
      .run();

  const base = () => ({ projectId: w.projectId, originUserId: lead });
  const inReview = (over: Parameters<typeof seedTaskRow>[0]) =>
    seedTaskRow({ ...over, state: "in_review", reviewRequired: true });

  it("assigned, sent back and approved reach the assignee alone, naming the task and the actor", async () => {
    const states = { task_assigned: "assigned", task_sent_back: "sent_back", task_approved: "done" } as const;
    for (const kind of ["task_assigned", "task_sent_back", "task_approved"] as const) {
      const extra =
        kind === "task_sent_back"
          ? { reviewRequired: true, reviewOutcome: "sent_back" as const }
          : kind === "task_approved"
            ? { reviewRequired: true, reviewOutcome: "approved" as const, closedAt: 1 }
            : {};
      const t = await seedTaskRow({ ...base(), assigneeId: cat2, state: states[kind], reviewerId: rev, ...extra });
      expect(await enqueueTaskNotifications(db(), { kind, taskId: t, actorUserId: lead, to: { userId: cat2 } })).toBe(1);
      expect(await outbox(t)).toEqual([{ user_id: cat2, kind, task_id: t, decision_id: null, actor_user_id: lead, sent_at: null }]);
    }
  });

  it("a person who assigns a task to themself hears nothing", async () => {
    const t = await seedTaskRow({ ...base(), originUserId: cat2, assigneeId: cat2, assignedBy: cat2 });
    expect(await enqueueTaskNotifications(db(), { kind: "task_assigned", taskId: t, actorUserId: cat2, to: { userId: cat2 } })).toBe(0);
    expect(await outbox(t)).toEqual([]);
  });

  it("in review with a named reviewer reaches that reviewer and not the leads", async () => {
    const t = await inReview({ ...base(), assigneeId: cat2, reviewerId: rev });
    expect(await enqueueTaskNotifications(db(), { kind: "task_in_review", taskId: t, actorUserId: cat2, to: { userId: rev } })).toBe(1);
    expect(await recipients(t)).toEqual([rev]);
  });

  it("in review in the stewards' pool reaches the federation's stewards and not its staff or the leads", async () => {
    const t = await inReview({ ...base(), assigneeId: cat2, reviewerPool: "federation_stewards", stewardRequired: true });
    expect(await enqueueTaskNotifications(db(), { kind: "task_in_review", taskId: t, actorUserId: cat2, to: { reviewerPool: "federation_stewards", able: async (ids) => new Set(ids) } })).toBe(1);
    expect(await recipients(t)).toEqual([steward]);
  });

  it("in review in the stewards' pool also reaches an admin of the federation's lead workspace with no membership", async () => {
    // The task's workspace is its federation's lead, so its admins are stewards by home.
    const leadAdmin = (await createTestUser({ tenantId: DEFAULT_TEST_TENANT_ID, name: "lead-admin", isAdmin: true })).id;
    const t = await inReview({ ...base(), assigneeId: cat2, reviewerPool: "federation_stewards", stewardRequired: true });
    expect(await enqueueTaskNotifications(db(), { kind: "task_in_review", taskId: t, actorUserId: cat2, to: { reviewerPool: "federation_stewards", able: async (ids) => new Set(ids) } })).toBe(2);
    expect(await recipients(t)).toEqual([leadAdmin, steward].sort());
  });

  it("in review in the stewards' pool leaves out a steward who cannot approve the work", async () => {
    const leadAdmin = (await createTestUser({ tenantId: DEFAULT_TEST_TENANT_ID, name: "lead-admin", isAdmin: true })).id;
    const t = await inReview({ ...base(), assigneeId: cat2, reviewerPool: "federation_stewards", stewardRequired: true });
    const able = async (ids: readonly string[]) => new Set(ids.filter((id) => id !== steward));
    expect(await enqueueTaskNotifications(db(), { kind: "task_in_review", taskId: t, actorUserId: cat2, to: { reviewerPool: "federation_stewards", able } })).toBe(1);
    expect(await recipients(t)).toEqual([leadAdmin]);
  });

  it("lists the lead workspace's admins as stewards only on the lead workspace", async () => {
    const leadAdmin = (await createTestUser({ tenantId: DEFAULT_TEST_TENANT_ID, name: "lead-admin", isAdmin: true })).id;
    // A staff grant does not make the lead admin a steward of a member workspace.
    await env.DB.prepare("INSERT INTO federation_memberships (id, user_id, federation_id, role, created_at) VALUES (?, ?, ?, 'staff', 1)")
      .bind(crypto.randomUUID(), leadAdmin, DEFAULT_TEST_FEDERATION_ID)
      .run();
    const onLead = await listFederationStewardIds(db(), DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID);
    expect(onLead).toContain(leadAdmin);
    expect(onLead).toContain(steward);
    const onMember = await listFederationStewardIds(db(), DEFAULT_TEST_FEDERATION_ID, "member-workspace");
    expect(onMember).not.toContain(leadAdmin);
    expect(onMember).toContain(steward);
  });

  it("in review with no reviewer reaches the project's leads, not other members, not the doer", async () => {
    // The doer is a second lead of the project.
    const t = await inReview({ ...base(), assigneeId: cat });
    expect(await enqueueTaskNotifications(db(), { kind: "task_in_review", taskId: t, actorUserId: cat, to: { projectLeads: true, able: async (ids) => new Set(ids) } })).toBe(1);
    expect(await recipients(t)).toEqual([lead]);
  });

  it("in review with no reviewer reaches the project's leads and its members with the Reviewer standing", async () => {
    // rev: member and Reviewer; rev2: Reviewer, not a member; cat2: member, Cataloguer.
    const standing = (userId: string, s: string, tenantId = DEFAULT_TEST_TENANT_ID) =>
      env.DB.prepare("INSERT OR REPLACE INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, ?, 1)").bind(tenantId, userId, s).run();
    await member(rev, "member");
    await standing(rev, "reviewer");
    await standing(rev2, "reviewer");
    await standing(cat2, "cataloguer");
    const t = await inReview({ ...base(), assigneeId: cat2 });
    expect(await enqueueTaskNotifications(db(), { kind: "task_in_review", taskId: t, actorUserId: cat2, to: { projectLeads: true, able: async (ids) => new Set(ids) } })).toBe(3);
    expect(await recipients(t)).toEqual([lead, cat, rev].sort());
    // Of them, only those who could review it.
    const other = await inReview({ ...base(), assigneeId: cat2 });
    expect(await enqueueTaskNotifications(db(), { kind: "task_in_review", taskId: other, actorUserId: cat2, to: { projectLeads: true, able: async (ids) => new Set(ids.filter((id) => id !== cat)) } })).toBe(2);
    expect(await recipients(other)).toEqual([lead, rev].sort());
  });

  it("a Reviewer standing set in another workspace does not count", async () => {
    await member(rev, "member");
    await env.DB.prepare("DELETE FROM workspace_standings WHERE user_id = ?").bind(rev).run();
    await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, 'reviewer', 1)").bind(SECOND_TEST_TENANT_ID, rev).run();
    const t = await inReview({ ...base(), assigneeId: cat2 });
    await enqueueTaskNotifications(db(), { kind: "task_in_review", taskId: t, actorUserId: cat2, to: { projectLeads: true, able: async (ids) => new Set(ids) } });
    expect(await recipients(t)).toEqual([lead, cat].sort());
  });

  it("a recipient whose digest is off gets no row; a task that is not there gives 0", async () => {
    await env.DB.prepare("UPDATE users SET digest_frequency = 'off' WHERE id = ?").bind(cat2).run();
    const t = await seedTaskRow({ ...base(), assigneeId: cat2 });
    expect(await enqueueTaskNotifications(db(), { kind: "task_assigned", taskId: t, actorUserId: lead, to: { userId: cat2 } })).toBe(0);
    expect(await outbox(t)).toEqual([]);
    expect(await enqueueTaskNotifications(db(), { kind: "task_assigned", taskId: "no-such-task", actorUserId: lead, to: { userId: cat2 } })).toBe(0);
  });

  it("a program's move has no actor to subtract and reaches the assignee", async () => {
    const t = await seedTaskRow({ ...base(), assigneeId: cat2 });
    expect(await enqueueTaskNotifications(db(), { kind: "task_assigned", taskId: t, actorUserId: null, to: { userId: cat2 } })).toBe(1);
    expect(await outbox(t)).toEqual([expect.objectContaining({ user_id: cat2, actor_user_id: null })]);
  });

  it("writes to the audience the move set, not to whoever holds the task now", async () => {
    // The task has moved on to cat since the move that assigned it to cat2.
    const t = await seedTaskRow({ ...base(), assigneeId: cat });
    expect(await enqueueTaskNotifications(db(), { kind: "task_assigned", taskId: t, actorUserId: lead, to: { userId: cat2 } })).toBe(1);
    expect(await recipients(t)).toEqual([cat2]);
  });

  it("a person of another workspace with no grant into the task's gets no row; a grant-holder does", async () => {
    const outsider = (await createTestUser({ tenantId: SECOND_TEST_TENANT_ID, name: "outsider" })).id;
    const t = await inReview({ ...base(), assigneeId: cat2 });
    expect(await enqueueTaskNotifications(db(), { kind: "task_in_review", taskId: t, actorUserId: lead, to: { userId: outsider } })).toBe(0);
    expect(await outbox(t)).toEqual([]);
    // The steward's home is the second workspace; the federation grant reaches the task's.
    expect(await enqueueTaskNotifications(db(), { kind: "task_in_review", taskId: t, actorUserId: lead, to: { userId: steward } })).toBe(1);
    expect(await recipients(t)).toEqual([steward]);
  });

  it("a grant reaches nobody while the task's workspace is suspended", async () => {
    const t = await inReview({ ...base(), assigneeId: cat2 });
    await env.DB.prepare("UPDATE tenants SET status = 'suspended' WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID).run();
    expect(await enqueueTaskNotifications(db(), { kind: "task_in_review", taskId: t, actorUserId: lead, to: { userId: steward } })).toBe(0);
    expect(await enqueueTaskNotifications(db(), { kind: "task_in_review", taskId: t, actorUserId: lead, to: { userId: rev } })).toBe(1);
  });

  it("never throws: a failing read returns 0", async () => {
    const broken = drizzle({
      prepare() {
        throw new Error("broken");
      },
    } as unknown as D1Database);
    await expect(enqueueTaskNotifications(broken, { kind: "task_assigned", taskId: "x", actorUserId: null, to: { userId: "u" } })).resolves.toBe(0);
  });
});

// @version v0.12.0
