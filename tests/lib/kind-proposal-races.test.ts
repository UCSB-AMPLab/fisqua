/**
 * Tests — record proposals: races, stale corrections, folding, access
 *
 * This suite drives record proposals against workerd's D1, in the
 * federation of `tests/helpers/proposal-world.ts`. It pins that:
 *
 *   - deleting a description and filing a proposal that cites it cannot
 *     both land: the deletion's batch refuses `has_open_proposals` when a
 *     filing landed after its read, and a filing's batch refuses
 *     `subject_not_found` when the description is gone;
 *   - two approvals naming the same new office at once end with one
 *     vocabulary term, which both records name;
 *   - the outbox keeps the ruling its move committed, even when another
 *     ruling lands before the notification is written;
 *   - a correction carries the task version it was opened on: an older
 *     one is refused `changed`;
 *   - a name that differs only in accented case is the same name, for
 *     `record_exists` and for the vocabulary;
 *   - the size check weighs the proposal with its citation;
 *   - removing a place's coordinates clears its precision, and a
 *     precision without coordinates is refused;
 *   - who may file and resubmit, across workspaces: a workspace of
 *     another federation, a federation that does not share, the wrong
 *     area, another member workspace's person, another proposer.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "../../app/db/schema";
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID, DEFAULT_TEST_TENANT_ID, SECOND_TEST_FEDERATION_ID, SECOND_TEST_TENANT_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestEntity } from "../helpers/entities";
import { createTestPlace } from "../helpers/places";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { racingDb } from "../helpers/racing-d1";
import { writeIdOf } from "../helpers/task-envelope";
import { actor, BOTH_AREAS, leadCtx, memberCtx, newPerson, pdb, seedProposalWorld, type ProposalWorld } from "../helpers/proposal-world";
import { approveTask, sendBackTask } from "../../app/lib/tasks/envelope.server";
import { fileMemberProposal, resubmitMemberProposal } from "../../app/lib/tasks/member-proposal.server";
import { deleteDescription } from "../../app/lib/description-delete.server";
import { enqueueTaskNotifications } from "../../app/lib/notifications.server";
import { PROPOSAL_MAX_BYTES } from "../../app/lib/tasks/kinds/proposal.server";

const count = async (q: string, ...binds: unknown[]) => (await env.DB.prepare(q).bind(...binds).first<{ n: number }>())!.n;

describe("record proposals, races, stale corrections, folding and access", () => {
  let w: ProposalWorld;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedProposalWorld();
  });

  const file = (proposal: unknown, by = w.proposer, areas: { records: boolean; authorities: boolean } = BOTH_AREAS) => fileMemberProposal(memberCtx(w, by, areas), { proposal, note: "" });
  const filed = async (proposal: unknown, by = w.proposer) => {
    const out = await file(proposal, by);
    if (!out.ok) throw new Error(JSON.stringify(out));
    return out.taskId;
  };
  const approve = async (taskId: string, editedResult?: unknown, note?: string) => approveTask(leadCtx(w.steward), { taskId, editedResult, note, expectedWriteId: await writeIdOf(taskId) });
  const sendBack = async (taskId: string, note: string) => sendBackTask(leadCtx(w.steward), { taskId, note, expectedWriteId: await writeIdOf(taskId) });
  const change = async (id: string, changes: Record<string, unknown>, recordType = "entity") => {
    const table = recordType === "entity" ? "entities" : "places";
    const u = (await env.DB.prepare(`SELECT updated_at AS u FROM ${table} WHERE id = ?`).bind(id).first<{ u: number }>())!.u;
    return { action: "change", recordType, recordId: id, baseUpdatedAt: u, changes, cited: { descriptionId: w.citedId } };
  };

  describe("deletion and filing", () => {
    it("refuses the deletion in its batch when a filing landed after its read", async () => {
      // The deletion reads, then a filing lands, then the deletion's batch runs.
      const del = deleteDescription(pdb(), {
        tenantId: w.member.id,
        descriptionId: w.citedId,
        userId: w.proposer.userId,
        now: Date.now(),
        afterRead: async () => {
          await filed(newPerson(w.citedId));
        },
      } as any);
      expect(await del).toMatchObject({ ok: false, reason: "has_open_proposals" });
      expect(await count("SELECT COUNT(*) AS n FROM descriptions WHERE id = ?", w.citedId)).toBe(1);
    });

    it("refuses a filing in its batch when the description was deleted after its read", async () => {
      const out = await fileMemberProposal({ ...memberCtx(w, w.proposer), afterRead: async () => {
        await env.DB.prepare("DELETE FROM descriptions WHERE id = ?").bind(w.citedId).run();
      } } as any, { proposal: newPerson(w.citedId), note: "" });
      expect(out).toMatchObject({ ok: false, reason: "subject_not_found" });
      expect(await count("SELECT COUNT(*) AS n FROM proposal_tasks")).toBe(0);
    });
  });

  describe("a filing whose ground changed before its batch", () => {
    const LEAD = DEFAULT_TEST_TENANT_ID;
    const refusedAfter = async (reason: string, statement: string, ...args: string[]) => {
      const out = await fileMemberProposal({ ...memberCtx(w, w.proposer), afterRead: async () => void (await env.DB.prepare(statement).bind(...args).run()) } as any, { proposal: newPerson(w.citedId), note: "" });
      expect(out, statement).toMatchObject({ ok: false, reason });
      expect(await count("SELECT COUNT(*) AS n FROM tasks"), statement).toBe(0);
    };

    it("is refused once the lead workspace is turned off, before the check or after it", async () => {
      await refusedAfter("kind_unavailable", "UPDATE tenants SET disabled_at = 5 WHERE id = ?", LEAD);
      expect(await file(newPerson(w.citedId))).toMatchObject({ ok: false, reason: "kind_unavailable" });
      await env.DB.prepare("UPDATE tenants SET disabled_at = NULL, status = 'suspended' WHERE id = ?").bind(LEAD).run();
      expect(await file(newPerson(w.citedId))).toMatchObject({ ok: false, reason: "kind_unavailable" });
      expect(await count("SELECT COUNT(*) AS n FROM tasks")).toBe(0);
    });

    it("is refused once the proposer's workspace leaves the federation", async () => {
      await refusedAfter("kind_unavailable", "UPDATE tenants SET federation_id = ? WHERE id = ?", SECOND_TEST_FEDERATION_ID, w.member.id);
    });

    it("says the person's access changed once they have no standing or no longer work in the area", async () => {
      await refusedAfter("access_changed", "UPDATE users SET is_records_admin = 0 WHERE id = ?", w.proposer.userId);
      await env.DB.prepare("UPDATE users SET is_records_admin = 1 WHERE id = ?").bind(w.proposer.userId).run();
      await refusedAfter("access_changed", "DELETE FROM workspace_standings WHERE user_id = ?", w.proposer.userId);
    });
  });

  it("approves nothing for a workspace that left the federation, the proposer's or the lead", async () => {
    const t = await filed(newPerson(w.citedId));
    const as = (DB: D1Database) => ({ ...leadCtx(w.steward), db: drizzle(DB, { schema }) });
    for (const [id, refusal] of [
      [w.member.id, { reason: "not_allowed", detail: "workspace_left" }],
      [DEFAULT_TEST_TENANT_ID, { reason: "access_changed" }],
    ] as const) {
      const moves = racingDb(async () => void (await env.DB.prepare("UPDATE tenants SET federation_id = ? WHERE id = ?").bind(SECOND_TEST_FEDERATION_ID, id).run()));
      expect(await approveTask(as(moves) as any, { taskId: t, expectedWriteId: await writeIdOf(t) })).toMatchObject({ ok: false, ...refusal });
      await env.DB.prepare("UPDATE tenants SET federation_id = ? WHERE id = ?").bind(w.member.federationId, id).run();
      expect(await count("SELECT COUNT(*) AS n FROM entities")).toBe(0);
    }
    expect(await approve(t)).toEqual({ ok: true });
  });

  it("makes one vocabulary term of a new office named by two approvals at once", async () => {
    const a = await filed(newPerson(w.citedId, { name: "Pedro Botero", givenName: "Pedro", office: "alcalde pedáneo" }));
    const b = await filed(newPerson(w.citedId, { name: "Juan Botero", givenName: "Juan", office: "alcalde pedáneo" }));
    const [x, y] = await Promise.all([approve(a), approve(b)]);
    expect([x, y]).toEqual([{ ok: true }, { ok: true }]);
    expect(await count("SELECT COUNT(*) AS n FROM vocabulary_terms WHERE canonical = 'alcalde pedáneo'")).toBe(1);
    expect(await count("SELECT COUNT(DISTINCT primary_function_id) AS n FROM entities WHERE primary_function = 'alcalde pedáneo'")).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM entities WHERE primary_function_id IS NULL")).toBe(0);
  });

  // The envelope's own hand-off is pinned in kind-proposal-ruling.test.ts; this pins the enqueue's use of the ruling it is given.
  it("keeps the ruling its move committed, whatever lands before the notification", async () => {
    const t = await filed(newPerson(w.citedId));
    expect(await sendBack(t, "Which office?")).toEqual({ ok: true });
    // Before the send-back's notification is written: a resubmission and an approval land.
    expect(await resubmitMemberProposal(memberCtx(w, w.proposer), { taskId: t, proposal: newPerson(w.citedId), note: "", expectedWriteId: await writeIdOf(t) })).toEqual({ ok: true });
    expect(await approve(t)).toEqual({ ok: true });
    await env.DB.prepare("DELETE FROM notification_outbox").run();
    await enqueueTaskNotifications(pdb(), { kind: "task_sent_back", taskId: t, actorUserId: w.steward.userId, to: { userId: w.proposer.userId }, ruling: { event: "sent_back", note: "Which office?", result: null, label: "José María Botero" } } as any);
    const rows = (await env.DB.prepare("SELECT detail FROM notification_outbox").all<{ detail: string }>()).results;
    expect(rows.map((r) => JSON.parse(r.detail))).toEqual([{ outcome: "sent_back", note: "Which office?", label: "José María Botero" }]);
  });

  it("refuses a correction opened on an older task version", async () => {
    const t = await filed(newPerson(w.citedId));
    expect(await sendBack(t, "Which office?")).toEqual({ ok: true });
    const older = await writeIdOf(t);
    expect(await resubmitMemberProposal(memberCtx(w, w.proposer), { taskId: t, proposal: newPerson(w.citedId, { office: "regidor" }), note: "", expectedWriteId: older })).toEqual({ ok: true });
    expect(await sendBack(t, "Still not clear")).toEqual({ ok: true });
    expect(await resubmitMemberProposal(memberCtx(w, w.proposer), { taskId: t, proposal: newPerson(w.citedId, { office: "stale" }), note: "", expectedWriteId: older })).toMatchObject({ ok: false, reason: "changed" });
    expect(JSON.parse((await pdb().select().from(schema.tasks).where(eq(schema.tasks.id, t)).get())!.result!).record.office).toBe("regidor");
  });

  it("takes a name that differs only in accented case for the same name", async () => {
    const a = await filed(newPerson(w.citedId, { name: "José Botero" }));
    const b = await filed(newPerson(w.citedId, { name: "JOSÉ BOTERO" }));
    expect(await approve(a)).toEqual({ ok: true });
    expect(await approve(b)).toMatchObject({ ok: false, reason: "record_exists" });
    await env.DB.prepare("INSERT INTO vocabulary_terms (id, federation_id, canonical, status, entity_count, created_at, updated_at) VALUES ('t-acc', ?, 'Alcalde Pedáneo', 'approved', 0, 1, 1)").bind(DEFAULT_TEST_FEDERATION_ID).run();
    const c = await filed(newPerson(w.citedId, { name: "Luis Botero", givenName: "Luis", office: "ALCALDE PEDÁNEO" }));
    expect(await approve(c)).toEqual({ ok: true });
    expect(await count("SELECT COUNT(*) AS n FROM vocabulary_terms WHERE canonical <> 'alcalde ordinario'")).toBe(1);
    expect(await count("SELECT COUNT(*) AS n FROM entities WHERE primary_function_id = 't-acc'")).toBe(1);
  });

  it("weighs the proposal with its citation", async () => {
    const e = await createTestEntity({ entityCode: "ne-r20001", displayName: "Joseph Botero" });
    const base = await change(e.id, { history: "" });
    const room = PROPOSAL_MAX_BYTES - new TextEncoder().encode(JSON.stringify(base)).length - 1;
    // Fits without the citation the server adds, not with it.
    expect(await file({ ...base, changes: { history: "x".repeat(room) } })).toMatchObject({ ok: false, reason: "too_large" });
  });

  it("clears the precision when the coordinates are removed, and refuses precision without coordinates", async () => {
    const p = await createTestPlace({ placeCode: "nl-r20001", label: "Honda", displayName: "Honda" });
    await env.DB.prepare("UPDATE places SET latitude = 5.2, longitude = -74.7, coordinate_precision = 'exact' WHERE id = ?").bind(p.id).run();
    const t = await filed(await change(p.id, { latitude: null, longitude: null, locationText: "by the river" }, "place"));
    expect(await approve(t)).toEqual({ ok: true });
    expect(await env.DB.prepare("SELECT latitude, coordinate_precision, location_text FROM places WHERE id = ?").bind(p.id).first()).toEqual({ latitude: null, coordinate_precision: null, location_text: "by the river" });
    expect(await file(await change(p.id, { coordinatePrecision: "approximate" }, "place"))).toMatchObject({ ok: false, reason: "invalid_result" });
  });

  describe("who may file and resubmit, across workspaces", () => {
    it("refuses a workspace of another federation, and a federation that does not share", async () => {
      const second = (await pdb().select().from(schema.tenants).where(eq(schema.tenants.id, SECOND_TEST_TENANT_ID)).get())!;
      await env.DB.prepare("UPDATE tenants SET authorities_enabled = 1 WHERE id = ?").bind(SECOND_TEST_TENANT_ID).run();
      const outsider = actor((await createTestUser({ name: "outsider", tenantId: SECOND_TEST_TENANT_ID })).id, SECOND_TEST_TENANT_ID);
      const repo = await createTestRepository({ tenantId: SECOND_TEST_TENANT_ID, code: "co-second" });
      const own = (await createTestDescription({ repositoryId: repo.id, tenantId: SECOND_TEST_TENANT_ID })).id;
      const ctx = { ...memberCtx(w, outsider), tenant: { ...second, authoritiesEnabled: true } };
      expect(await fileMemberProposal(ctx, { proposal: newPerson(w.citedId), note: "" })).toMatchObject({ ok: false, reason: "subject_not_found" });
      expect(await fileMemberProposal(ctx, { proposal: newPerson(own), note: "" })).toMatchObject({ ok: false, reason: "kind_unavailable" });
      await env.DB.prepare("UPDATE federations SET shared_authorities_enabled = 0 WHERE id = ?").bind(DEFAULT_TEST_FEDERATION_ID).run();
      expect(await file(newPerson(w.citedId))).toMatchObject({ ok: false, reason: "kind_unavailable" });
      expect(await count("SELECT COUNT(*) AS n FROM tasks")).toBe(0);
    });

    it("refuses the wrong area: a records worker's change, an authorities worker's new record, and their resubmissions", async () => {
      const e = await createTestEntity({ entityCode: "ne-r20002", displayName: "Joseph Botero" });
      expect(await file(await change(e.id, { displayName: "José Botero" }), w.proposer, { records: true, authorities: false })).toMatchObject({ ok: false, reason: "not_allowed" });
      expect(await file(newPerson(w.citedId), w.proposer, { records: false, authorities: true })).toMatchObject({ ok: false, reason: "not_allowed" });
      const c = await filed(await change(e.id, { displayName: "José Botero" }));
      expect(await sendBack(c, "Cite the will")).toEqual({ ok: true });
      expect(await resubmitMemberProposal(memberCtx(w, w.proposer, { records: true, authorities: false }), { taskId: c, proposal: await change(e.id, { displayName: "José Botero" }), note: "", expectedWriteId: await writeIdOf(c) })).toMatchObject({ ok: false, reason: "not_allowed" });
      expect(await resubmitMemberProposal(memberCtx(w, w.proposer, { records: false, authorities: true }), { taskId: c, proposal: await change(e.id, { displayName: "José Botero" }), note: "", expectedWriteId: await writeIdOf(c) })).toEqual({ ok: true });
    });

    it("refuses a resubmission by another member workspace's person, and by another proposer of the same workspace", async () => {
      const t = await filed(newPerson(w.citedId));
      expect(await sendBack(t, "Which office?")).toEqual({ ok: true });
      const now = Date.now();
      await env.DB.prepare(
        "INSERT INTO tenants (id, slug, name, kind, descriptive_standard, status, crowdsourcing_enabled, vocabulary_hub_enabled, publish_pipeline_enabled, multi_repository_enabled, authorities_enabled, federation_id, created_at, updated_at) VALUES ('t-komuni', 'komuni', 'Komuni', 'tenant', 'isadg', 'active', 0, 1, 0, 0, 1, ?, ?, ?)",
      )
        .bind(DEFAULT_TEST_FEDERATION_ID, now, now)
        .run();
      const komuni = (await pdb().select().from(schema.tenants).where(eq(schema.tenants.id, "t-komuni")).get())!;
      const otherMember = actor((await createTestUser({ name: "komuni", tenantId: "t-komuni" })).id, "t-komuni");
      const proposal = newPerson(w.citedId);
      expect(await resubmitMemberProposal(memberCtx(w, otherMember, BOTH_AREAS, komuni), { taskId: t, proposal, note: "", expectedWriteId: await writeIdOf(t) })).toMatchObject({ ok: false });
      expect(await resubmitMemberProposal(memberCtx(w, w.outsider), { taskId: t, proposal, note: "", expectedWriteId: await writeIdOf(t) })).toMatchObject({ ok: false, reason: "not_allowed" });
      expect(await count("SELECT COUNT(*) AS n FROM tasks WHERE id = ? AND state = 'sent_back'", t)).toBe(1);
    });
  });
});

// @version v0.12.0
