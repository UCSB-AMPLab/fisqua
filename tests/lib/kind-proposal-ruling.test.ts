/**
 * Tests — record proposals: the committed ruling, the journal, the areas
 *
 * This suite drives record proposals against workerd's D1, in the
 * federation of `tests/helpers/proposal-world.ts`. It pins that:
 *
 *   - what the outbox keeps of a send-back is the ruling the envelope
 *     committed, through the envelope's own hand-off: a resubmission and
 *     an approval that land after the send-back's batch and before its
 *     notification change nothing in it, and a record renamed in between
 *     does not rename the snapshot;
 *   - the journal leaves the record's term link out, when a proposal
 *     creates a person and when it changes an office, whether the term
 *     was found before the batch or written in it;
 *   - a new-record proposal is resubmitted only from the records area;
 *   - another member workspace's person, citing a description of their
 *     own, is refused `not_allowed`.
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
import { applyMigrations, cleanDatabase, DEFAULT_TEST_FEDERATION_ID } from "../helpers/db";
import { createTestUser } from "../helpers/auth";
import { createTestEntity } from "../helpers/entities";
import { createTestRepository } from "../helpers/repositories";
import { createTestDescription } from "../helpers/descriptions";
import { envCtx, writeIdOf } from "../helpers/task-envelope";
import { actor, BOTH_AREAS, leadCtx, memberCtx, newPerson, pdb, seedProposalWorld, type ProposalWorld } from "../helpers/proposal-world";
import { approveTask, sendBackTask } from "../../app/lib/tasks/envelope.server";
import { fileMemberProposal, resubmitMemberProposal } from "../../app/lib/tasks/member-proposal.server";
import { TASK_KINDS } from "../../app/lib/tasks/registry.server";
import type { TaskActor } from "../../app/lib/tasks/contract";

/** A D1 binding that runs `hook` once, right after its first batch commits. */
function afterFirstBatch(hook: () => Promise<void>): D1Database {
  let fired = false;
  return new Proxy(env.DB, {
    get(target, prop) {
      if (prop === "batch") {
        return async (stmts: D1PreparedStatement[]) => {
          const out = await target.batch(stmts);
          if (!fired) {
            fired = true;
            await hook();
          }
          return out;
        };
      }
      const v = (target as any)[prop];
      return typeof v === "function" ? v.bind(target) : v;
    },
  });
}

const details = async () => (await env.DB.prepare("SELECT detail FROM notification_outbox WHERE kind = 'proposal_ruled' ORDER BY created_at, rowid").all<{ detail: string }>()).results.map((r) => JSON.parse(r.detail));

describe("record proposals, the committed ruling, the journal and the areas", () => {
  let w: ProposalWorld;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedProposalWorld();
  });

  const filed = async (proposal: unknown, by = w.proposer) => {
    const out = await fileMemberProposal(memberCtx(w, by), { proposal, note: "" });
    if (!out.ok) throw new Error(JSON.stringify(out));
    return out.taskId;
  };
  const stewardCtxOver = (db: D1Database) => ({ ...envCtx(w.steward, { kinds: TASK_KINDS, tenant: { authoritiesEnabled: true } }), db: drizzle(db, { schema }) });
  const change = async (id: string, changes: Record<string, unknown>) => {
    const u = (await env.DB.prepare("SELECT updated_at AS u FROM entities WHERE id = ?").bind(id).first<{ u: number }>())!.u;
    return { action: "change", recordType: "entity", recordId: id, baseUpdatedAt: u, changes, cited: { descriptionId: w.citedId } };
  };

  it("keeps the send-back the envelope committed, through its own hand-off", async () => {
    const t = await filed(newPerson(w.citedId));
    const raced = afterFirstBatch(async () => {
      // After the send-back commits, before its notification: a resubmission and an approval.
      expect(await resubmitMemberProposal(memberCtx(w, w.proposer), { taskId: t, proposal: newPerson(w.citedId, { name: "José María Botero Vélez" }), note: "", expectedWriteId: await writeIdOf(t) })).toEqual({ ok: true });
      expect(await approveTask(leadCtx(w.steward), { taskId: t, expectedWriteId: await writeIdOf(t) })).toEqual({ ok: true });
    });
    expect(await sendBackTask(stewardCtxOver(raced), { taskId: t, note: "Which office?", expectedWriteId: await writeIdOf(t) })).toEqual({ ok: true });
    // Each ruling as it was made; the rows' order follows their moves' clocks, not this test's.
    expect((await details()).sort((x, y) => x.outcome.localeCompare(y.outcome))).toEqual([
      { outcome: "approved", note: null, label: "José María Botero Vélez" },
      { outcome: "sent_back", note: "Which office?", label: "José María Botero" },
    ]);
  });

  it("keeps the record's name as it was at the ruling, renamed after", async () => {
    const e = await createTestEntity({ entityCode: "ne-r30001", displayName: "Old" });
    const t = await filed(await change(e.id, { primaryFunction: "regidor" }));
    const raced = afterFirstBatch(async () => {
      await env.DB.prepare("UPDATE entities SET display_name = 'Later' WHERE id = ?").bind(e.id).run();
    });
    expect(await sendBackTask(stewardCtxOver(raced), { taskId: t, note: "Which office?", expectedWriteId: await writeIdOf(t) })).toEqual({ ok: true });
    expect(await details()).toEqual([{ outcome: "sent_back", note: "Which office?", label: "Old" }]);
  });

  it("leaves the term link out of the journal when a proposal creates a person or changes an office", async () => {
    await env.DB.prepare("INSERT INTO vocabulary_terms (id, federation_id, canonical, status, entity_count, created_at, updated_at) VALUES ('t-held', ?, 'regidor', 'approved', 0, 1, 1)").bind(DEFAULT_TEST_FEDERATION_ID).run();
    const created = await filed(newPerson(w.citedId, { office: "regidor" }));
    expect(await approveTask(leadCtx(w.steward), { taskId: created, expectedWriteId: await writeIdOf(created) })).toEqual({ ok: true });
    const e = await createTestEntity({ entityCode: "ne-r30002", displayName: "Joseph Botero" });
    const found = await filed(await change(e.id, { primaryFunction: "regidor" }));
    expect(await approveTask(leadCtx(w.steward), { taskId: found, expectedWriteId: await writeIdOf(found) })).toEqual({ ok: true });
    const fresh = await filed(await change(e.id, { primaryFunction: "alcalde de la hermandad" }));
    expect(await approveTask(leadCtx(w.steward), { taskId: fresh, expectedWriteId: await writeIdOf(fresh) })).toEqual({ ok: true });
    const rows = await pdb().select().from(schema.changelog).all();
    const diffs = rows.filter((r) => r.recordType === "entity" && (r.kind === "create" || r.kind === "update")).map((r) => JSON.parse(r.diff));
    expect(diffs.length).toBe(3);
    for (const d of diffs) expect(Object.keys(d)).not.toContain("primaryFunctionId");
    expect((await pdb().select().from(schema.entities).where(eq(schema.entities.id, e.id)).get())!.primaryFunctionId).not.toBeNull();
  });

  it("resubmits a new-record proposal only from the records area", async () => {
    const t = await filed(newPerson(w.citedId));
    expect(await sendBackTask(leadCtx(w.steward), { taskId: t, note: "Which office?", expectedWriteId: await writeIdOf(t) })).toEqual({ ok: true });
    expect(await resubmitMemberProposal(memberCtx(w, w.proposer, { records: false, authorities: true }), { taskId: t, proposal: newPerson(w.citedId), note: "", expectedWriteId: await writeIdOf(t) })).toMatchObject({ ok: false, reason: "not_allowed" });
    expect(await resubmitMemberProposal(memberCtx(w, w.proposer, { records: true, authorities: false }), { taskId: t, proposal: newPerson(w.citedId), note: "", expectedWriteId: await writeIdOf(t) })).toEqual({ ok: true });
  });

  it("refuses another member workspace's person, citing their own description, not_allowed", async () => {
    const t = await filed(newPerson(w.citedId));
    expect(await sendBackTask(leadCtx(w.steward), { taskId: t, note: "Which office?", expectedWriteId: await writeIdOf(t) })).toEqual({ ok: true });
    const now = Date.now();
    await env.DB.prepare(
      "INSERT INTO tenants (id, slug, name, kind, descriptive_standard, status, crowdsourcing_enabled, vocabulary_hub_enabled, publish_pipeline_enabled, multi_repository_enabled, authorities_enabled, federation_id, created_at, updated_at) VALUES ('t-komuni', 'komuni', 'Komuni', 'tenant', 'isadg', 'active', 0, 1, 0, 0, 1, ?, ?, ?)",
    )
      .bind(DEFAULT_TEST_FEDERATION_ID, now, now)
      .run();
    const komuni = (await pdb().select().from(schema.tenants).where(eq(schema.tenants.id, "t-komuni")).get())!;
    const repo = await createTestRepository({ tenantId: "t-komuni", code: "co-komuni" });
    const own = (await createTestDescription({ repositoryId: repo.id, tenantId: "t-komuni" })).id;
    const person: TaskActor = actor((await createTestUser({ name: "komuni", tenantId: "t-komuni" })).id, "t-komuni");
    expect(await resubmitMemberProposal(memberCtx(w, person, BOTH_AREAS, komuni), { taskId: t, proposal: newPerson(own), note: "", expectedWriteId: await writeIdOf(t) })).toMatchObject({ ok: false, reason: "not_allowed" });
  });
});

// @version v0.12.0
