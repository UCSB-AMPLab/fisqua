/**
 * Record proposals from the project description editor
 *
 * The people and places section of the project description editor
 * (`/projects/:id/describe/:entryId`) offers "Propose a new record…" when
 * the search finds no record, and lists the proposals citing the entry
 * that wait for review. Its proposal window posts to the editor route's
 * action, which hands the move here:
 *
 *   - `propose_record`: a new record citing the entry, filed in the
 *     federation lead's standing project for the stewards
 *     (`fileMemberProposal`), by whoever may edit the entry's links
 *     (`canEditEntryLinks`, checked by the filing), a volunteer holding
 *     the entry's task included;
 *   - `resubmit_proposal`: a proposal citing the entry that a steward sent
 *     back, corrected and resent by its proposer. A proposal that cites
 *     another entry, or none, is not found here.
 *
 * Answers are those of the description editor's window: `{ ok: true,
 * message }`, `{ ok: false, errors }` for fields the minimum refuses, or
 * `{ ok: false, reason }` for a refused filing.
 *
 * @version v0.12.0
 */

import { drizzle } from "drizzle-orm/d1";
import { and, eq } from "drizzle-orm";
import { tenantContext, userContext, type Tenant, type User } from "../context";
import { proposalTasks } from "../db/schema";
import { minimumErrors } from "./authority-minimum";
import { fileProposalFromRequest, proposalFromForm, resubmitProposalFromRequest } from "./proposal-form.server";
import { proposalSchema } from "./tasks/kinds/proposal.server";

type Ctx = { get: (key: any) => any; cloudflare: { env: { DB: D1Database } } };

const text = (form: FormData, key: string) => ((form.get(key) as string | null) ?? "").trim();

/** Runs a proposal move from the project description editor (module header). */
export async function entryProposalMove(context: Ctx, entryId: string, intent: "propose_record" | "resubmit_proposal", form: FormData) {
  const db = drizzle(context.cloudflare.env.DB);
  const user: User = context.get(userContext);
  const tenant: Tenant = context.get(tenantContext);
  // The window cites the entry of the page, whatever it posts.
  form.set("citedEntryId", entryId);
  form.delete("citedDescriptionId");
  form.delete("citedReference");
  const raw = await proposalFromForm(db, tenant.id, form);
  const parsed = proposalSchema.safeParse(raw);
  if (!parsed.success) return { ok: false as const, errors: minimumErrors(parsed.error) };
  if (intent === "propose_record") {
    const out = await fileProposalFromRequest(db, tenant, user, parsed.data, text(form, "note"), context);
    return out.ok ? { ok: true as const, message: "proposal_filed" } : { ok: false as const, reason: out.reason };
  }
  const taskId = text(form, "taskId");
  const row = await db
    .select({ taskId: proposalTasks.taskId })
    .from(proposalTasks)
    .where(and(eq(proposalTasks.taskId, taskId), eq(proposalTasks.proposerTenantId, tenant.id), eq(proposalTasks.citedEntryId, entryId)))
    .get();
  if (!row) throw new Response("Not found", { status: 404 });
  const out = await resubmitProposalFromRequest(db, tenant, user, taskId, text(form, "writeId"), parsed.data, text(form, "note"), context);
  return out.ok ? { ok: true as const, message: "proposal_resent" } : { ok: false as const, reason: out.reason };
}

// @version v0.12.0
