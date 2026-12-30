/**
 * Tests — record proposals: the name an edited approval sends
 *
 * This suite drives record proposals against workerd's D1, in the
 * federation of `tests/helpers/proposal-world.ts`. It pins that the
 * ruling's snapshot names the record as the steward approved it: an
 * approval with a corrected name sends the corrected name, and a
 * decline sends the name filed.
 *
 * Every value here is a test value.
 *
 * @version v0.12.0
 */
import { describe, it, expect, beforeAll, beforeEach } from "vitest";
import { env } from "cloudflare:test";
import { applyMigrations, cleanDatabase } from "../helpers/db";
import { writeIdOf } from "../helpers/task-envelope";
import { leadCtx, memberCtx, newPerson, seedProposalWorld, type ProposalWorld } from "../helpers/proposal-world";
import { approveTask } from "../../app/lib/tasks/envelope.server";
import { fileMemberProposal } from "../../app/lib/tasks/member-proposal.server";

const details = async () => (await env.DB.prepare("SELECT detail FROM notification_outbox WHERE kind = 'proposal_ruled' ORDER BY created_at, rowid").all<{ detail: string }>()).results.map((r) => JSON.parse(r.detail));

describe("record proposals, the name an edited approval sends", () => {
  let w: ProposalWorld;
  beforeAll(applyMigrations);
  beforeEach(async () => {
    await cleanDatabase();
    w = await seedProposalWorld();
  });

  const filed = async (proposal: unknown) => {
    const out = await fileMemberProposal(memberCtx(w, w.proposer), { proposal, note: "" });
    if (!out.ok) throw new Error(JSON.stringify(out));
    return out.taskId;
  };

  it("names the record as approved with a corrected surname", async () => {
    const t = await filed(newPerson(w.citedId));
    const edited = newPerson(w.citedId, { name: "José María Botero Vélez" });
    expect(await approveTask(leadCtx(w.steward), { taskId: t, editedResult: edited, note: "Corrected surname", expectedWriteId: await writeIdOf(t) })).toEqual({ ok: true });
    expect(await details()).toEqual([{ outcome: "edited", note: "Corrected surname", label: "José María Botero Vélez" }]);
  });

  it("names the record as filed when the steward declines it", async () => {
    const t = await filed(newPerson(w.citedId));
    expect(await approveTask(leadCtx(w.steward), { taskId: t, editedResult: { decision: "decline", note: "Already catalogued" }, note: "Already catalogued", expectedWriteId: await writeIdOf(t) })).toEqual({ ok: true });
    expect(await details()).toEqual([{ outcome: "declined", note: "Already catalogued", label: "José María Botero" }]);
  });
});

// @version v0.12.0
