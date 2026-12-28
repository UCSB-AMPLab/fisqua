/**
 * Tests — telling the proposer how their record proposal was reviewed
 *
 * This suite files record proposals from a member workspace (AHR) into
 * the lead's standing project, rules them through the envelope, and runs
 * `runNotificationSweep` against workerd's D1 with a captured transport.
 * It pins that:
 *
 *   - approving, approving with changes, declining and sending back a
 *     member's proposal each write one `proposal_ruled` row for the
 *     proposer, whose home is the member workspace, past the filter that
 *     keeps task rows to people of the task's workspace; no
 *     `task_approved` or `task_sent_back` row is written for them;
 *   - the digest names the outcome and links to the cited description on
 *     the proposer's own workspace host, not the lead's, or to their work
 *     page there when they may no longer open the records area;
 *   - a declined proposal's item carries the steward's note, escaped;
 *   - the item is the ruling as it was made: a proposal sent back and
 *     resubmitted before the sweep reads "Sent back to you", never
 *     "Approved"; a declined change whose record is merged away since
 *     still reaches the proposer, under the name it had.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { drizzle } from "drizzle-orm/d1";
import { eq } from "drizzle-orm";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser, storeAccess } from "../helpers/auth";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { seedRoleLists } from "../helpers/vocabulary";
import { envCtx, writeIdOf } from "../helpers/task-envelope";
import { AHR_TENANT_ID } from "../../app/lib/tenant";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import { approveTask, sendBackTask } from "../../app/lib/tasks/envelope.server";
import { fileMemberProposal, resubmitMemberProposal } from "../../app/lib/tasks/member-proposal.server";
import { createTestEntity } from "../helpers/entities";
import { runNotificationSweep } from "../../app/lib/notification-sweep.server";
import type { TaskActor } from "../../app/lib/tasks/contract";
import type { AppConfig } from "../../app/lib/config.server";

const db = () => drizzle(env.DB, { schema });
const HOST_SUFFIX = ".fisqua.test";
const NOW = 1_800_000_000_000;
const APP_CONFIG: AppConfig = { appName: "Fisqua", senderEmail: "noreply@example.test" };

function actor(userId: string, tenantId: string, over: Partial<TaskActor> = {}): TaskActor {
  return { userId, standing: "cataloguer", tenantId, isWorkspaceAdmin: false, areaAdmin: new Set(), leadOf: new Set(), isSteward: false, ...over };
}

describe("telling the proposer", () => {
  let citedId: string;
  let proposer: TaskActor;
  let proposerEmail: string;
  let steward: TaskActor;
  let sent: Array<{ to: string; html: string }>;

  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    sent = [];
    const now = Date.now();
    await env.DB.prepare("UPDATE federations SET shared_authorities_enabled = 1 WHERE id = ?").bind(DEFAULT_TEST_FEDERATION_ID).run();
    await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 1, authorities_enabled = 1 WHERE id = ?").bind(DEFAULT_TEST_TENANT_ID).run();
    await env.DB.prepare(
      "INSERT INTO tenants (id, slug, name, kind, descriptive_standard, status, crowdsourcing_enabled, vocabulary_hub_enabled, publish_pipeline_enabled, multi_repository_enabled, authorities_enabled, federation_id, created_at, updated_at) VALUES (?, 'ahr', 'Archivo Histórico de Rionegro', 'tenant', 'isadg', 'active', 0, 1, 0, 0, 1, ?, ?, ?)",
    )
      .bind(AHR_TENANT_ID, DEFAULT_TEST_FEDERATION_ID, now, now)
      .run();
    await seedRoleLists(DEFAULT_TEST_FEDERATION_ID, [{ list: "entity_role", code: "official", position: 1 }]);
    const repo = await createTestRepository({ tenantId: AHR_TENANT_ID, code: "co-ahr" });
    citedId = (await createTestDescription({ repositoryId: repo.id, tenantId: AHR_TENANT_ID, title: "Libro capitular" })).id;
    const p = await createTestUser({ name: "Proposer", tenantId: AHR_TENANT_ID });
    proposer = actor(p.id, AHR_TENANT_ID);
    proposerEmail = p.email;
    steward = await storeAccess(actor((await createTestUser({ name: "Steward", isAdmin: true })).id, DEFAULT_TEST_TENANT_ID, { standing: "reviewer", isSteward: true, isWorkspaceAdmin: true }));
    // The proposer works in the records area, where a new record is proposed, and in the authorities area, where a change is.
    await env.DB.prepare("UPDATE users SET locale = 'en', last_digest_at = NULL, is_records_admin = 1, is_authorities_admin = 1 WHERE id = ?").bind(proposer.userId).run();
    // Their standing in their own workspace, which a resend's batch asks again.
    await env.DB.prepare("INSERT INTO workspace_standings (tenant_id, user_id, standing, set_at) VALUES (?, ?, 'cataloguer', 1)").bind(AHR_TENANT_ID, proposer.userId).run();
  });

  const member = async () => (await db().select().from(schema.tenants).where(eq(schema.tenants.id, AHR_TENANT_ID)).get())!;
  const proposal = (name = "José María Botero") => ({
    action: "new",
    record: { type: "person", name, surname: "Botero", givenName: "José María", office: "alcalde", cited: { descriptionId: citedId, nameAsWritten: name, role: "official" } },
  });
  const file = async (name?: string) => {
    const out = await fileMemberProposal({ db: db(), tenant: await member(), actor: proposer, areas: { records: true, authorities: true }, now: Date.now() }, { proposal: proposal(name), note: "" });
    if (!out.ok) throw new Error(JSON.stringify(out));
    return out.taskId;
  };
  const lead = () => envCtx(steward, { kinds: TASK_KINDS, tenant: { authoritiesEnabled: true } });
  const rows = async () => (await env.DB.prepare("SELECT kind, task_id FROM notification_outbox WHERE user_id = ? ORDER BY created_at").bind(proposer.userId).all<{ kind: string; task_id: string }>()).results;
  const sweep = () =>
    runNotificationSweep(db(), {
      now: NOW,
      hostSuffix: HOST_SUFFIX,
      appConfig: APP_CONFIG,
      sendEmail: async (to, _subject, html) => {
        sent.push({ to, html });
      },
      kinds: TASK_KINDS,
    });

  it("writes one proposal_ruled row for the member proposer on each ruling", async () => {
    const a = await file("Uno");
    expect(await approveTask(lead(), { taskId: a, expectedWriteId: await writeIdOf(a) })).toEqual({ ok: true });
    const b = await file("Dos");
    expect(await sendBackTask(lead(), { taskId: b, note: "Which office?", expectedWriteId: await writeIdOf(b) })).toEqual({ ok: true });
    const c = await file("Tres");
    expect(await approveTask(lead(), { taskId: c, editedResult: { decision: "decline", note: "Already recorded" }, note: "Already recorded", expectedWriteId: await writeIdOf(c) })).toEqual({ ok: true });
    expect((await rows()).map((r) => [r.kind, r.task_id])).toEqual([
      ["proposal_ruled", a],
      ["proposal_ruled", b],
      ["proposal_ruled", c],
    ]);
  });

  it("links to the cited description on the proposer's own host, and carries a decline's note", async () => {
    const t = await file();
    expect(await approveTask(lead(), { taskId: t, editedResult: { decision: "decline", note: "Recorded as <ne-x>" }, note: "Recorded as <ne-x>", expectedWriteId: await writeIdOf(t) })).toEqual({ ok: true });
    expect(await sweep()).toMatchObject({ failed: 0 });
    const { html } = sent.find((m) => m.to === proposerEmail)!;
    expect(html).toContain(`href="https://ahr${HOST_SUFFIX}/admin/descriptions/${citedId}"`);
    expect(html).not.toContain(`https://neogranadina${HOST_SUFFIX}`.concat("/tareas"));
    expect(html).toContain("Declined");
    expect(html).toContain("Recorded as &lt;ne-x&gt;");
    expect(html).toContain("José María Botero");
  });

  it("links a proposer who may no longer open the records area to their work page, or to the workspace's home without the work system", async () => {
    const t = await file();
    await env.DB.prepare("UPDATE users SET is_records_admin = 0, is_authorities_admin = 0 WHERE id = ?").bind(proposer.userId).run();
    expect(await approveTask(lead(), { taskId: t, editedResult: { decision: "decline", note: "No" }, note: "No", expectedWriteId: await writeIdOf(t) })).toEqual({ ok: true });
    // The proposer's workspace has the work system off: its home.
    expect(await sweep()).toMatchObject({ failed: 0 });
    let { html } = sent.find((m) => m.to === proposerEmail)!;
    expect(html).toContain(`href="https://ahr${HOST_SUFFIX}/"`);
    expect(html).not.toContain("/admin/descriptions/");
    expect(html).not.toContain("/mi-trabajo");
    // With the work system on: their work page.
    await env.DB.prepare("UPDATE tenants SET crowdsourcing_enabled = 1 WHERE id = ?").bind(AHR_TENANT_ID).run();
    await env.DB.prepare("UPDATE notification_outbox SET sent_at = NULL WHERE user_id = ? AND kind = 'proposal_ruled'").bind(proposer.userId).run();
    await env.DB.prepare("UPDATE users SET last_digest_at = NULL WHERE id = ?").bind(proposer.userId).run();
    sent.length = 0;
    expect(await sweep()).toMatchObject({ failed: 0 });
    ({ html } = sent.find((m) => m.to === proposerEmail)!);
    expect(html).toContain(`href="https://ahr${HOST_SUFFIX}/mi-trabajo"`);
    expect(html).not.toContain("/admin/descriptions/");
  });

  it("tells the ruling as it was made, after a resubmission or a merge", async () => {
    const t = await file("Cuatro");
    expect(await sendBackTask(lead(), { taskId: t, note: "Which office?", expectedWriteId: await writeIdOf(t) })).toEqual({ ok: true });
    expect(await resubmitMemberProposal({ db: db(), tenant: await member(), actor: proposer, areas: { records: true, authorities: true }, now: Date.now() }, { taskId: t, proposal: proposal("Cuatro"), note: "", expectedWriteId: await writeIdOf(t) })).toEqual({ ok: true });
    const e = await createTestEntity({ entityCode: "ne-dg0001", displayName: "Joseph Botero" });
    const u = (await env.DB.prepare("SELECT updated_at AS u FROM entities WHERE id = ?").bind(e.id).first<{ u: number }>())!.u;
    const out = await fileMemberProposal(
      { db: db(), tenant: await member(), actor: proposer, areas: { records: true, authorities: true }, now: Date.now() },
      { proposal: { action: "change", recordType: "entity", recordId: e.id, baseUpdatedAt: u, changes: { displayName: "José Botero" }, cited: { descriptionId: citedId } }, note: "" },
    );
    if (!out.ok) throw new Error(JSON.stringify(out));
    expect(await approveTask(lead(), { taskId: out.taskId, editedResult: { decision: "decline", note: "Not this one" }, note: "Not this one", expectedWriteId: await writeIdOf(out.taskId) })).toEqual({ ok: true });
    const other = await createTestEntity({ entityCode: "ne-dg0002", displayName: "José Botero" });
    await env.DB.prepare("UPDATE entities SET merged_into = ? WHERE id = ?").bind(other.id, e.id).run();
    expect(await sweep()).toMatchObject({ failed: 0 });
    const { html } = sent.find((m) => m.to === proposerEmail)!;
    expect(html).toContain("Sent back to you");
    expect(html).not.toContain("· Approved");
    expect(html).toContain("Declined");
    expect(html).toContain("Not this one");
    expect(html).toContain("José Botero");
  });
});

// @version v0.12.0
