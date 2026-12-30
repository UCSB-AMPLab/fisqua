/**
 * Tests — record proposals: blank required names
 *
 * This suite drives record proposals against workerd's D1, in the
 * federation of `tests/helpers/proposal-world.ts`. It pins that:
 *
 *   - a change that gives a required name only spaces is refused, filed
 *     by a member or approved with a steward's edit, and nothing is
 *     written to the record;
 *   - a required name is stored trimmed;
 *   - the ruling's snapshot names the record by the first name of the
 *     ruled result that is not blank, else by the name the move read.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase } from "../helpers/db";
import { createTestPlace } from "../helpers/places";
import { writeIdOf } from "../helpers/task-envelope";
import { leadCtx, memberCtx, pdb, seedProposalWorld, type ProposalWorld } from "../helpers/proposal-world";
import { approveTask } from "../../app/lib/tasks/envelope.server";
import { fileMemberProposal } from "../../app/lib/tasks/member-proposal.server";
import { enqueueTaskNotifications } from "../../app/lib/notifications.server";

const placeRow = async (id: string) => (await env.DB.prepare("SELECT label, display_name AS displayName, updated_at AS u FROM places WHERE id = ?").bind(id).first<{ label: string; displayName: string; u: number }>())!;

describe("record proposals, blank required names", () => {
  let w: ProposalWorld;
  let placeId: string;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedProposalWorld();
    placeId = (await createTestPlace({ placeCode: "ne-pl0001", label: "La Vega", displayName: "La Vega, Cundinamarca" } as any)).id;
  });

  const change = async (changes: Record<string, unknown>) => ({ action: "change", recordType: "place", recordId: placeId, baseUpdatedAt: (await placeRow(placeId)).u, changes, cited: { descriptionId: w.citedId } });
  const file = async (changes: Record<string, unknown>) => fileMemberProposal(memberCtx(w, w.proposer), { proposal: await change(changes), note: "" });

  it("refuses a change whose required name is only spaces", async () => {
    expect(await file({ displayName: "   " })).toMatchObject({ ok: false, reason: "invalid_result" });
    expect(await file({ label: "   " })).toMatchObject({ ok: false, reason: "invalid_result" });
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM tasks").first<{ n: number }>())!.n).toBe(0);
  });

  it("refuses a steward's edit that leaves a required name only spaces, and writes nothing", async () => {
    const out = await file({ displayName: "La Vega de San Juan" });
    if (!out.ok) throw new Error(JSON.stringify(out));
    const before = await placeRow(placeId);
    const edited = await change({ displayName: "   ", label: "Town" });
    expect(await approveTask(leadCtx(w.steward), { taskId: out.taskId, editedResult: edited, note: "", expectedWriteId: await writeIdOf(out.taskId) })).toMatchObject({ ok: false, reason: "invalid_result" });
    expect(await placeRow(placeId)).toEqual(before);
  });

  it("stores a required name trimmed", async () => {
    const out = await file({ displayName: "  La Vega de San Juan  " });
    if (!out.ok) throw new Error(JSON.stringify(out));
    expect(await approveTask(leadCtx(w.steward), { taskId: out.taskId, expectedWriteId: await writeIdOf(out.taskId) })).toEqual({ ok: true });
    expect((await placeRow(placeId)).displayName).toBe("La Vega de San Juan");
  });

  it("names the record by the first name of the ruled result that is not blank, else as read", async () => {
    const out = await file({ displayName: "La Vega de San Juan" });
    if (!out.ok) throw new Error(JSON.stringify(out));
    await env.DB.prepare("DELETE FROM notification_outbox").run();
    const enqueue = (result: unknown) =>
      enqueueTaskNotifications(pdb(), { kind: "task_approved", taskId: out.taskId, actorUserId: w.steward.userId, to: { userId: w.proposer.userId }, ruling: { event: "edited", note: "x", result: JSON.stringify(result), label: "La Vega" } } as any);
    await enqueue({ action: "change", changes: { displayName: "   ", label: "Town" } });
    await enqueue({ action: "change", changes: { displayName: "   " } });
    await enqueue({ action: "new", record: { name: "  " } });
    const labels = (await env.DB.prepare("SELECT detail FROM notification_outbox WHERE kind = 'proposal_ruled' ORDER BY created_at, rowid").all<{ detail: string }>()).results.map((r) => JSON.parse(r.detail).label);
    expect(labels).toEqual(["Town", "La Vega", "La Vega"]);
  });
});

// @version v0.12.0
